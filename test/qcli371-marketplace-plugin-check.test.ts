import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * QCLI-371 (opum-doc ADR "Distribute lore and quest agent skills through the
 * plugin marketplace", rulings (a)-(c), Amendment 1 rulings 18-19,
 * Amendment 2 rulings 20-22). init and `agents --check` detect the
 * opum-tasks plugin through each runtime's own `plugin list --json` and
 * report one of four states without mutating anything;
 * `agents --update-instructions` runs the update for an installed plugin and
 * never installs or enables one.
 *
 * Hermetic: fake `claude` and `codex` executables on PATH serve a scripted
 * listing and append every invocation to a log, so each case asserts what was
 * RUN as well as what was reported. The real agent CLIs are never reached.
 */
const source = resolve(import.meta.dir, "../src/cli/main.ts");

const claudeRow = (enabled: boolean) =>
  JSON.stringify([
    { id: "other@opum", version: "1.0.0", enabled: true },
    { id: "opum-tasks@opum", version: "0.9.9", enabled, scope: "user" },
  ]);
// Shape measured from codex-cli 0.155.1 in an isolated CODEX_HOME.
const codexRow = (enabled: boolean) =>
  JSON.stringify({
    installed: [
      {
        pluginId: "opum-tasks@opum",
        name: "opum-tasks",
        marketplaceName: "opum",
        version: "0.9.9",
        installed: true,
        enabled,
      },
    ],
    available: [],
  });

let root: string;
let bin: string;
let log: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qcli371-"));
  // Outside the project: programs are not looked up inside it.
  bin = await mkdtemp(join(realpathSync.native(tmpdir()), "qcli371-bin-"));
  log = join(root, ".fake-calls.log");
  const git = Bun.spawn(["git", "init", "-q"], { cwd: root });
  expect(await git.exited).toBe(0);
});
afterEach(async () => {
  await rm(bin, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

/** A fake runtime CLI: `plugin list --json` prints `listing` (or exits
 * `listExit`), every other call exits `otherExit`. All calls are logged. */
async function fake(
  runtime: "claude" | "codex",
  options: { listing?: string; listExit?: number; otherExit?: number },
) {
  const listingFile = join(bin, `${runtime}.listing`);
  await writeFile(listingFile, options.listing ?? "");
  const script = `#!/bin/sh
echo "${runtime} $*" >> "${log}"
if [ "$1 $2 $3" = "plugin list --json" ]; then
  cat "${listingFile}"
  exit ${options.listExit ?? 0}
fi
exit ${options.otherExit ?? 0}
`;
  const path = join(bin, runtime);
  await writeFile(path, script);
  await chmod(path, 0o755);
}

async function quest(...arguments_: readonly string[]) {
  const env: Record<string, string | undefined> = {
    ...Bun.env,
    PATH: `${bin}:/usr/bin:/bin`,
  };
  delete env.OPUM_TASKS_AGENT_PLUGINS;
  delete env.OPUM_TASKS_TASK_STORE;
  const child = Bun.spawn([process.execPath, source, ...arguments_], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const result = {
    exitCode: await child.exited,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  };
  // Parsed on access, not eagerly: a human-form call returns plain text, and
  // a test that asserts on `stdout` must not fail on an unparseable payload.
  return {
    ...result,
    get json() {
      return JSON.parse(result.stdout || result.stderr);
    },
  };
}

async function calls(): Promise<string[]> {
  try {
    return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const overrideLine = (file: string, scope: string, collaborators = "") =>
  `plugin-claude-override ${file} (${scope} scope) sets opum-tasks@opum to disabled${collaborators}, and is the effective setting in this checkout`;

async function settings(file: string, enabled: boolean) {
  await mkdir(join(root, ".claude"), { recursive: true });
  await writeFile(
    join(root, ".claude", file),
    JSON.stringify({ enabledPlugins: { "opum-tasks@opum": enabled } }),
  );
}

test("claude: a local settings override is named, and the remedy is --scope local", async () => {
  // DEC-238 (a6) Q1 RULED A. The listing reports the user-scope row, so a
  // remedy built from it prints `--scope user`, which fails "already enabled
  // at user scope" while .claude/settings.local.json disables the plugin.
  await fake("claude", { listing: claudeRow(false) });
  await settings("settings.local.json", false);
  const result = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(result.exitCode).toBe(0);
  expect(result.json.data.plugin.override).toEqual({
    file: ".claude/settings.local.json",
    scope: "local",
  });
  expect(result.json.data.plugin.remedy).toContain("--scope local");
  expect(result.json.data.plugin.remedy).not.toContain("--scope user");
  // The listing's own row scope is still reported as the runtime gave it.
  expect(result.json.data.plugin.scope).toBe("user");
  // --json carries the structure, not the sentences.
  expect(result.stdout).not.toContain("plugin-claude-override");
  expect(result.stdout).not.toContain("agents-coverage");
  const human = await quest("agents", "--check", "--target", "claude");
  expect(human.stdout).toContain(
    overrideLine(".claude/settings.local.json", "local"),
  );
  expect(human.stdout).not.toContain("wins over");
  expect(human.stdout).not.toContain("collaborator");
  // (a9) 5: the override line comes before the remedy, in both forms.
  for (const out of [
    human.stdout,
    (await quest("agents", "--check", "--target", "claude", "--plain")).stdout,
  ]) {
    expect(out).toContain(overrideLine(".claude/settings.local.json", "local"));
    expect(out.indexOf("plugin-claude-override")).toBeLessThan(
      out.indexOf("claude plugin enable"),
    );
  }
});

test("claude: a committed project override gets the local remedy and the collaborator clause", async () => {
  // DEC-238 (a9) 7: the project file disables it for every collaborator, and
  // the machine-only way past it is --scope local, never --scope project.
  await fake("claude", { listing: claudeRow(false) });
  await settings("settings.json", false);
  const project = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(project.json.data.plugin.override).toEqual({
    file: ".claude/settings.json",
    scope: "project",
  });
  expect(project.json.data.plugin.remedy).toBe(
    "claude plugin enable opum-tasks@opum --scope local",
  );
  const human = await quest("agents", "--check", "--target", "claude");
  expect(human.stdout).toContain(
    overrideLine(".claude/settings.json", "project", " for every collaborator"),
  );
  // DEC-238 (a10): the ruled bytes, verbatim.
  expect(human.stdout).toContain(
    "plugin-claude-override .claude/settings.json (project scope) sets opum-tasks@opum to disabled for every collaborator, and is the effective setting in this checkout",
  );
  await settings("settings.local.json", false);
  const both = await quest("agents", "--check", "--target", "claude", "--json");
  expect(both.json.data.plugin.override).toEqual({
    file: ".claude/settings.local.json",
    scope: "local",
  });
});

test("claude: an explicit local true beats a project false, so there is no override", async () => {
  // Opus finding 1(a): Claude's precedence is local over project, so the
  // plugin is enabled and the project file is not the deciding one.
  await fake("claude", { listing: claudeRow(false) });
  await settings("settings.local.json", true);
  await settings("settings.json", false);
  const result = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(result.json.data.plugin.override).toBeUndefined();
  expect(result.json.data.plugin.remedy).toBe(
    "claude plugin enable opum-tasks@opum --scope user",
  );
  const human = await quest("agents", "--check", "--target", "claude");
  expect(human.stdout).not.toContain("plugin-claude-override");
});

test("claude: an installed row ignores a file disable, and the update runs at the row scope", async () => {
  // Opus finding 1(b): the override is gated on state. An installed row with
  // a project false must not reach `--scope project`, nor print the sentence.
  await fake("claude", { listing: claudeRow(true) });
  await settings("settings.json", false);
  const check = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(check.json.data.plugin.state).toBe("installed");
  expect(check.json.data.plugin.override).toBeUndefined();
  expect(check.json.data.plugin.remedy).toContain("--scope user");
  const human = await quest("agents", "--check", "--target", "claude");
  expect(human.stdout).not.toContain("plugin-claude-override");
  const update = await quest(
    "agents",
    "--update-instructions",
    "--target",
    "claude",
    "--json",
  );
  expect(update.exitCode).toBe(0);
  const ran = await calls();
  expect(ran).toContain("claude plugin update opum-tasks@opum --scope user");
  expect(ran.filter((call) => call.includes("--scope project"))).toEqual([]);
  expect(ran.filter((call) => call.includes("plugin enable"))).toEqual([]);
});

test("claude: a managed row with a local file disable keeps the managed remedy and no override", async () => {
  await fake("claude", {
    listing: JSON.stringify([
      {
        id: "opum-tasks@opum",
        version: "0.9.9",
        enabled: false,
        scope: "managed",
      },
    ]),
  });
  await settings("settings.local.json", false);
  const result = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(result.json.data.plugin.override).toBeUndefined();
  // DEC-238 (a9) 7: the ruled text byte for byte, and no command anywhere.
  expect(result.json.data.plugin.remedy).toBe(
    "an administrator's managed setting disables it",
  );
  const human = await quest("agents", "--check", "--target", "claude");
  expect(human.stdout).toContain(
    "an administrator's managed setting disables it",
  );
  expect(human.stdout).not.toContain("claude plugin");
  expect(human.stdout).not.toContain("plugin-claude-override");
});

test("claude: with no settings file there is no override in --json, --plain or the human view", async () => {
  await fake("claude", { listing: claudeRow(false) });
  const json = await quest("agents", "--check", "--target", "claude", "--json");
  expect(json.json.data.plugin.override).toBeUndefined();
  expect(json.stdout).not.toContain("plugin-claude-override");
  for (const form of [[], ["--plain"]]) {
    const out = await quest("agents", "--check", "--target", "claude", ...form);
    expect(out.stdout).not.toContain("plugin-claude-override");
    expect(out.stdout).toContain("agents-coverage ");
  }
});

test("claude: a non-regular settings file is not read", async () => {
  // Opus finding 3: a directory (or symlink to a device) at the settings path
  // is skipped rather than read.
  await fake("claude", { listing: claudeRow(false) });
  await mkdir(join(root, ".claude/settings.local.json"), { recursive: true });
  const result = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(result.exitCode).toBe(0);
  expect(result.json.data.plugin.override).toBeUndefined();
});

test("codex: no project settings override is read, and the codex remedy is unchanged", async () => {
  await fake("codex", { listing: codexRow(false) });
  await mkdir(join(root, ".claude"), { recursive: true });
  await writeFile(
    join(root, ".claude/settings.local.json"),
    JSON.stringify({ enabledPlugins: { "opum-tasks@opum": false } }),
  );
  const result = await quest(
    "agents",
    "--check",
    "--target",
    "codex",
    "--json",
  );
  expect(result.exitCode).toBe(0);
  expect(result.json.data.plugin.override).toBeUndefined();
  expect(result.json.data.plugin.remedy).toContain("$CODEX_HOME/config.toml");
});

for (const runtime of ["claude", "codex"] as const) {
  const row = runtime === "claude" ? claudeRow : codexRow;

  test(`${runtime}: --check reports all four states and never runs anything but the list`, async () => {
    const cases = [
      { listing: row(true), expected: "installed" },
      { listing: row(false), expected: "disabled" },
      {
        listing:
          runtime === "claude" ? "[]" : '{"installed":[],"available":[]}',
        expected: "not-installed",
      },
      { listing: "not json", expected: "not-detectable" },
      { listing: "[]", listExit: 1, expected: "not-detectable" },
    ];
    for (const { expected, ...options } of cases) {
      await fake(runtime, options);
      const result = await quest(
        "agents",
        "--check",
        "--target",
        runtime,
        "--json",
      );
      expect(result.exitCode).toBe(0);
      expect(result.json.data.plugin).toMatchObject({
        runtime,
        id: "opum-tasks@opum",
        state: expected,
      });
    }
    expect(
      (await calls()).every((call) => call === `${runtime} plugin list --json`),
    ).toBe(true);
    expect((await calls()).length).toBe(cases.length);
  });

  test(`${runtime}: a disabled plugin is never reported installed, and --check prints the enable remedy`, async () => {
    await fake(runtime, { listing: row(false) });
    const plugin = (
      await quest("agents", "--check", "--target", runtime, "--json")
    ).json.data.plugin;
    expect(plugin.state).toBe("disabled");
    expect(plugin.remedy).toContain(
      runtime === "claude"
        ? "claude plugin enable opum-tasks@opum"
        : '[plugins."opum-tasks@opum"]',
    );
  });

  test(`${runtime}: the coverage sentence states what the state verdict covers`, async () => {
    // DEC-238 (a6), QCLI-532: the sentence is shared with lore-cli (LCLI-765) with this
    // CLI's own verdict word, printed as its own record in human/--plain only.
    // A disabled plugin changes neither `state` nor the exit code.
    await fake(runtime, { listing: row(false) });
    const init = await quest(
      "agents",
      "--update-instructions",
      "--target",
      runtime,
    );
    expect(init.exitCode).toBe(0);
    const result = await quest(
      "agents",
      "--check",
      "--target",
      runtime,
      "--json",
    );
    expect(result.exitCode).toBe(0);
    expect(result.json.data.state).toBe("current");
    expect(result.json.data.stateScope).toBeUndefined();
    expect(result.json.data.plugin.state).toBe("disabled");
    const human = await quest("agents", "--check", "--target", runtime);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain(
      "agents-coverage current covers the managed block and the skill file only, not plugin enablement",
    );
  });

  test(`${runtime}: --update-instructions RUNS the update for an installed plugin`, async () => {
    await fake(runtime, { listing: row(true) });
    const result = await quest(
      "agents",
      "--update-instructions",
      "--target",
      runtime,
      "--json",
    );
    expect(result.exitCode).toBe(0);
    expect(result.json.data.plugin).toMatchObject({
      state: "installed",
      update: "ran",
      updateOk: true,
    });
    expect(await calls()).toEqual(
      runtime === "claude"
        ? [
            "claude plugin list --json",
            "claude plugin update opum-tasks@opum --scope user",
          ]
        : [
            "codex plugin list --json",
            "codex plugin marketplace upgrade opum",
            "codex plugin add opum-tasks@opum",
          ],
    );
  });

  test(`${runtime}: a failed update is reported with its command, and the instructions update still succeeds`, async () => {
    await fake(runtime, { listing: row(true), otherExit: 3 });
    const result = await quest(
      "agents",
      "--update-instructions",
      "--target",
      runtime,
      "--json",
    );
    expect(result.exitCode).toBe(0);
    expect(result.json.data.state).toBe("current");
    expect(result.json.data.plugin).toMatchObject({
      update: "ran",
      updateOk: false,
    });
    expect(result.json.data.plugin.remedy).toContain(
      runtime === "claude" ? "claude plugin update" : "codex plugin add",
    );
  });

  test(`${runtime}: --update-instructions never enables a disabled plugin or installs a missing one`, async () => {
    for (const [listing, state] of [
      [row(false), "disabled"],
      [runtime === "claude" ? "[]" : '{"installed":[]}', "not-installed"],
    ] as const) {
      await rm(log, { force: true });
      await fake(runtime, { listing });
      const result = await quest(
        "agents",
        "--update-instructions",
        "--target",
        runtime,
        "--json",
      );
      expect(result.exitCode).toBe(0);
      expect(result.json.data.plugin).toMatchObject({
        state,
        update: "not-run",
      });
      expect(result.json.data.plugin.remedy).toBeString();
      expect(await calls()).toEqual([`${runtime} plugin list --json`]);
    }
  });
}

test("a runtime CLI missing from PATH is not-detectable, never not-installed", async () => {
  const result = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--json",
  );
  expect(result.json.data.plugin).toMatchObject({
    state: "not-detectable",
    reason: "claude was not found on PATH.",
  });
});

test("init reports each selected runtime's plugin, before writing, and runs only the list", async () => {
  await fake("claude", { listing: claudeRow(false) });
  await fake("codex", { listing: codexRow(true) });
  for (const [target, expected] of [
    ["claude", { claude: { state: "disabled" } }],
    ["codex", { codex: { state: "installed" } }],
  ] as const) {
    await rm(join(root, ".opum/tasks"), { recursive: true, force: true });
    const result = await quest(
      "init",
      "--agent-instructions",
      "--target",
      target,
      "--json",
    );
    expect(result.exitCode).toBe(0);
    expect(result.json.data.plugins).toMatchObject(expected);
  }
  expect(await calls()).toEqual([
    "claude plugin list --json",
    "codex plugin list --json",
  ]);
});

test("antigravity has no marketplace plugin: no check, no runtime started", async () => {
  await fake("claude", { listing: claudeRow(true) });
  await fake("codex", { listing: codexRow(true) });
  const init = await quest(
    "init",
    "--agent-instructions",
    "--target",
    "antigravity",
    "--json",
  );
  expect(init.json.data).not.toHaveProperty("plugins");
  const check = await quest(
    "agents",
    "--check",
    "--target",
    "antigravity",
    "--json",
  );
  expect(check.json.data).not.toHaveProperty("plugin");
  expect(await calls()).toEqual([]);
});

test("OPUM_TASKS_AGENT_PLUGINS=off (the suite default) starts no runtime at all", async () => {
  await fake("claude", { listing: claudeRow(true) });
  const env = { ...Bun.env, PATH: `${bin}:/usr/bin:/bin` };
  expect(Bun.env.OPUM_TASKS_AGENT_PLUGINS).toBe("off");
  const child = Bun.spawn(
    [
      process.execPath,
      source,
      "agents",
      "--update-instructions",
      "--target",
      "claude",
      "--json",
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe", env },
  );
  expect(await child.exited).toBe(0);
  const data = JSON.parse(await new Response(child.stdout).text()).data;
  expect(data.plugin).toMatchObject({
    state: "not-detectable",
    update: "not-run",
  });
  expect(await calls()).toEqual([]);
});

// ---- QCLI-371 review findings and ruling 25 ----

test("ruling 25: a bare --update-instructions names no runtime, so it reports and runs no plugin update", async () => {
  await fake("codex", { listing: codexRow(true) });
  const result = await quest("agents", "--update-instructions", "--json");
  expect(result.exitCode).toBe(0);
  expect(result.json.data.plugin).toMatchObject({
    runtime: "codex",
    state: "installed",
    update: "not-run",
  });
  expect(result.json.data.plugin.remedy).toContain(
    "codex plugin marketplace upgrade opum",
  );
  expect(await calls()).toEqual(["codex plugin list --json"]);
});

test("ruling 25: the Codex update says it refreshed the whole opum marketplace", async () => {
  await fake("codex", { listing: codexRow(true) });
  const result = await quest(
    "agents",
    "--update-instructions",
    "--target",
    "codex",
    "--json",
  );
  // QCLI-384: worded as lore-cli's CODEX_MARKETPLACE_NOTICE (46133fc0).
  expect(result.json.data.plugin.updateDetail).toContain(
    "refreshes every opum plugin installed in Codex (opum-lore included)",
  );
});

test("claude scope: a local row for ANOTHER project is not this project's install, and is never updated", async () => {
  await fake("claude", {
    listing: JSON.stringify([
      {
        id: "opum-tasks@opum",
        scope: "local",
        enabled: true,
        projectPath: "/some/other/project",
      },
    ]),
  });
  const result = await quest(
    "agents",
    "--update-instructions",
    "--target",
    "claude",
    "--json",
  );
  expect(result.json.data.plugin).toMatchObject({
    state: "not-installed",
    update: "not-run",
  });
  expect(await calls()).toEqual(["claude plugin list --json"]);
});

test("claude scope: this project's disabled local row overrides an enabled user row, in either order", async () => {
  for (const order of ["user-first", "local-first"] as const) {
    const user = { id: "opum-tasks@opum", scope: "user", enabled: true };
    const local = {
      id: "opum-tasks@opum",
      scope: "local",
      enabled: false,
      projectPath: root,
    };
    await fake("claude", {
      listing: JSON.stringify(
        order === "user-first" ? [user, local] : [local, user],
      ),
    });
    const plugin = (
      await quest("agents", "--check", "--target", "claude", "--json")
    ).json.data.plugin;
    expect({ order, state: plugin.state, scope: plugin.scope }).toEqual({
      order,
      state: "disabled",
      scope: "local",
    });
  }
});

test("codex: a plugin only in available[] is not installed, and a row with no enabled field reads installed (never synthesised as disabled)", async () => {
  await fake("codex", {
    listing: JSON.stringify({
      installed: [],
      available: [{ pluginId: "opum-tasks@opum", enabled: true }],
    }),
  });
  expect(
    (await quest("agents", "--check", "--target", "codex", "--json")).json.data
      .plugin.state,
  ).toBe("not-installed");
  await fake("codex", {
    listing: JSON.stringify({
      installed: [{ pluginId: "opum-tasks@opum", version: "1.0.0" }],
    }),
  });
  expect(
    (await quest("agents", "--check", "--target", "codex", "--json")).json.data
      .plugin.state,
  ).toBe("installed");
});

test("rows present but none readable (the list shape moved) is not-detectable, never not-installed", async () => {
  await fake("claude", { listing: JSON.stringify([{ name: "opum-tasks" }]) });
  await fake("codex", {
    listing: JSON.stringify({ installed: [{ id: "opum-tasks@opum" }] }),
  });
  for (const runtime of ["claude", "codex"] as const) {
    const plugin = (
      await quest("agents", "--check", "--target", runtime, "--json")
    ).json.data.plugin;
    expect({ runtime, state: plugin.state }).toEqual({
      runtime,
      state: "not-detectable",
    });
  }
});

test("codex: a non-zero list exit is not-detectable even with a well-formed listing", async () => {
  await fake("codex", { listing: codexRow(true), listExit: 2 });
  const plugin = (
    await quest("agents", "--check", "--target", "codex", "--json")
  ).json.data.plugin;
  expect(plugin.state).toBe("not-detectable");
  expect(plugin.reason).toContain("exited 2");
});

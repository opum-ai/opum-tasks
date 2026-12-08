import { expect, test } from "bun:test";
import {
  copyFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LEGACY_ALIAS_MARKER } from "../src/application/legacy-alias.ts";

/**
 * OTSK-594 / DEC-317 (a2) Q8-ii. `browser` lives in the module binary and is
 * enabled only by the alias launcher's marker.
 *
 * Conditions 1-3 and the alias acceptance criterion are evidenced here.
 * Condition 4 (opum-e2e qualifies quest browser through the alias and the
 * refusal of tasks browser) is owed downstream to opum-e2e; condition 5 (the
 * marker and gated code leave with the alias) is owned by OTSK-592.
 *
 * The marker is an argument, so a person can type it. Nothing here claims
 * otherwise: the property tested is that no AMBIENT path (environment) sets it.
 */

const ROOT = new URL("..", import.meta.url).pathname;
const MAIN = join(ROOT, "src/cli/main.ts");
const ALIAS_BIN = join(ROOT, "npm/quest-alias/bin/quest.cjs");

function cli(argv: readonly string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [MAIN, ...argv], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    cwd: ROOT,
    // A gate that lets browser through starts a server that never exits; the
    // timeout turns that into a failing assertion instead of a hung run.
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  };
}

test("the alias launcher repeats the marker constant exactly", () => {
  const launcher = readFileSync(ALIAS_BIN, "utf8");
  expect(launcher).toContain(
    `const LEGACY_ALIAS_MARKER = ${JSON.stringify(LEGACY_ALIAS_MARKER)};`,
  );
});

test("the alias package pins @opum-ai/tasks exactly at the module version", () => {
  const alias = JSON.parse(
    readFileSync(join(ROOT, "npm/quest-alias/package.json"), "utf8"),
  );
  const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(alias.name).toBe("@opum-ai/quest");
  expect(alias.version).toBe(root.version);
  expect(alias.dependencies).toEqual({ "@opum-ai/tasks": root.version });
  expect(Object.keys(alias.bin)).toEqual(["quest"]);
});

// Condition 1.
test("browser without the marker is refused exactly as an unknown verb", () => {
  for (const mode of ["--json", "--plain"]) {
    const browser = cli(["browser", mode]);
    const unknown = cli(["no-such-verb-otsk594", mode]);
    expect(browser.status).not.toBe(0);
    expect(browser.status).toBe(unknown.status);
    expect(browser.stdout).toBe(unknown.stdout);
    expect(browser.stderr).toBe(unknown.stderr);
  }
});

// Condition 2.
test("browser appears in neither the help nor the manifest", () => {
  const manifest = cli(["manifest", "--json"]);
  expect(manifest.status).toBe(0);
  const names = (
    JSON.parse(manifest.stdout).data.commands as { name: string }[]
  ).map((entry) => entry.name);
  expect(names).not.toContain("browser");
  expect(manifest.stdout).not.toContain("browser.started");

  const help = cli(["help", "--json"]);
  expect(help.status).toBe(0);
  expect(help.stdout).not.toContain('"browser"');
  expect(help.stdout).not.toContain("browser.started");

  const topic = cli(["help", "browser", "--json"]);
  expect(topic.status).not.toBe(0);
});

// Condition 3.
test("no environment variable sets the marker", () => {
  const names = new Set([
    "OPUM_TASKS_LEGACY_ALIAS",
    "OPUM_TASKS_LEGACY",
    "OPUM_TASKS_BROWSER",
    "OPUM_TASKS_LEGACY_ALIAS_MARKER",
    "QUEST_LEGACY_ALIAS",
    "QUEST_LEGACY",
    "QUEST_BROWSER",
    "QUEST_LEGACY_ALIAS_MARKER",
  ]);
  // Every OPUM_TASKS_* and QUEST_* name the source reads, found by scanning it,
  // so a new variable cannot slip past this test. The task-store overrides are
  // left out: pointing them at a bogus path changes the run, not the gate.
  for (const file of new Bun.Glob("src/**/*.ts").scanSync({ cwd: ROOT })) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const match of text.matchAll(/\b(?:OPUM_TASKS|QUEST)_[A-Z0-9_]+/g)) {
      if (!match[0].endsWith("_TASK_STORE") && !match[0].endsWith("__"))
        names.add(match[0]);
    }
  }
  expect(names.size).toBeGreaterThan(8);

  for (const value of ["1", "true", LEGACY_ALIAS_MARKER]) {
    const env = Object.fromEntries([...names].map((name) => [name, value]));
    const browser = cli(["browser", "--json"], env);
    const unknown = cli(["no-such-verb-otsk594", "--json"], env);
    expect(browser.status).not.toBe(0);
    expect(browser.status).toBe(unknown.status);
    expect(browser.stdout).toBe(unknown.stdout);
    expect(browser.stderr).toBe(unknown.stderr);
  }
});

// DEC-317 (a4): accepted only as the FIRST argv token. Anywhere else it is an
// ordinary unknown argument, exactly like a made-up one.
test("the marker anywhere but first is an ordinary unknown argument", () => {
  const made = "--not-the-marker=quest";
  for (const [late, ordinary] of [
    [
      ["--json", LEGACY_ALIAS_MARKER, "browser"],
      ["--json", made, "browser"],
    ],
    [
      ["manifest", "--json", LEGACY_ALIAS_MARKER],
      ["manifest", "--json", made],
    ],
    [
      ["browser", LEGACY_ALIAS_MARKER, "--json"],
      ["browser", made, "--json"],
    ],
  ] as const) {
    const a = cli(late);
    const b = cli(ordinary);
    expect(a.status).not.toBe(0);
    expect(a.status).toBe(b.status);
    expect(a.stdout).toBe(b.stdout);
    // The refusal names the unknown argument, so compare with it substituted.
    const name = (token: string) => token.split("=")[0] ?? token;
    expect(a.stderr.split(name(LEGACY_ALIAS_MARKER)).join(name(made))).toBe(
      b.stderr,
    );
  }
});

test("the marker is in neither the help nor the manifest", () => {
  for (const argv of [["help", "--json"], ["manifest", "--json"], []]) {
    const result = cli(argv);
    expect(result.stdout).not.toContain("legacy-alias");
    expect(result.stdout).not.toContain(LEGACY_ALIAS_MARKER);
  }
  const alias = cli([LEGACY_ALIAS_MARKER, "manifest", "--json"]);
  expect(alias.stdout).not.toContain(LEGACY_ALIAS_MARKER);
});

test("under the marker the manifest and help list browser, and the marker is consumed", () => {
  const manifest = cli([LEGACY_ALIAS_MARKER, "manifest", "--json"]);
  expect(manifest.status).toBe(0);
  const names = (
    JSON.parse(manifest.stdout).data.commands as { name: string }[]
  ).map((entry) => entry.name);
  expect(names.at(-1)).toBe("browser");
  const version = cli([LEGACY_ALIAS_MARKER, "--version"]);
  expect(version.status).toBe(0);
  expect(version.stdout).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
});

/**
 * Builds the layout an install produces, around the REAL launcher and the REAL
 * module wrapper: node_modules/@opum-ai/{quest,tasks,tasks-<host>}. The one
 * stand-in is the platform binary, a script that runs this source tree's CLI,
 * because the committed binaries are built from a release's source and the
 * marker is new in this one.
 */
function installAlias() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "otsk594-")));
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
  const executable = join(host, "bin", "opum-tasks");
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(MAIN)} "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return { base, bin: join(alias, "bin/quest.cjs") };
}

test("the built alias bin runs the module and identifies as quest", () => {
  const { bin } = installAlias();
  const manifest = spawnSync("node", [bin, "manifest", "--json"], {
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
  const names = (
    JSON.parse(manifest.stdout).data.commands as { name: string }[]
  ).map((entry) => entry.name);
  expect(names).toContain("browser");
  const help = spawnSync("node", [bin, "help", "init", "--plain"], {
    encoding: "utf8",
  });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("quest init");
});

test("quest browser works through the built alias bin", async () => {
  const { bin, base } = installAlias();
  const workspace = join(base, "workspace");
  mkdirSync(workspace);
  expect(spawnSync("git", ["init", "-q"], { cwd: workspace }).status).toBe(0);
  expect(
    spawnSync(process.execPath, [MAIN, "init"], { cwd: workspace }).status,
  ).toBe(0);
  const child = spawn("node", [bin, "browser", "--json"], {
    cwd: workspace,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = await new Promise<string>((resolve) => {
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) resolve(text);
    });
    child.on("close", () => resolve(text));
    setTimeout(() => resolve(text), 20_000);
  });
  child.kill("SIGTERM");
  expect(JSON.parse(output.split("\n")[0] ?? "").kind).toBe("browser.started");
});

test("the same alias layout refuses browser when run without the marker", () => {
  const { base } = installAlias();
  const wrapper = join(base, "node_modules/@opum-ai/tasks/bin/opum-tasks.cjs");
  const browser = spawnSync("node", [wrapper, "browser", "--json"], {
    encoding: "utf8",
  });
  const unknown = spawnSync(
    "node",
    [wrapper, "no-such-verb-otsk594", "--json"],
    {
      encoding: "utf8",
    },
  );
  expect(browser.status).not.toBe(0);
  expect(browser.status).toBe(unknown.status);
  expect(browser.stdout).toBe(unknown.stdout);
});

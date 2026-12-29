import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliAgentPluginPort } from "../src/adapters/agents/cli-agent-plugins.ts";
import {
  printable,
  unnamableScopeRemedy,
} from "../src/application/agents/agent-plugins.ts";

/**
 * QCLI-380: text a runtime supplies (list stderr, version, scope, update
 * output) is foreign bytes on its way to --plain stdout and to a remedy a
 * user may paste into a shell. Each case below is one input measured to leak
 * at origin/dev f21783a. lore-cli fixed the same defects in dc09ca98
 * (opum-ai/lore-cli#291).
 *
 * Hermetic: fake `claude` and `codex` on PATH; every call is logged.
 */
const source = resolve(import.meta.dir, "../src/cli/main.ts");
const ESC = "\u001b";
const BEL = "\u0007";

let root: string;
let bin: string;
let log: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qcli380-"));
  // Outside the project: programs are not looked up inside it.
  bin = await mkdtemp(join(realpathSync.native(tmpdir()), "qcli380-bin-"));
  log = join(root, ".fake-calls.log");
  const git = Bun.spawn(["git", "init", "-q"], { cwd: root });
  expect(await git.exited).toBe(0);
});
afterEach(async () => {
  await rm(bin, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

/** A fake runtime CLI: `plugin list --json` runs `list`, every other call
 * runs `other`. Both are shell fragments; all calls are logged. */
async function fake(
  runtime: "claude" | "codex",
  options: { list: string; other?: string },
) {
  const script = `#!/bin/sh
echo "${runtime} $*" >> "${log}"
if [ "$1 $2 $3" = "plugin list --json" ]; then
${options.list}
exit $?
fi
${options.other ?? "exit 0"}
`;
  const path = join(bin, runtime);
  await writeFile(path, script);
  await chmod(path, 0o755);
}

/** A shell fragment that prints `listing` verbatim, from a file, so no shell
 * quoting can reinterpret its escapes. */
async function listingFrom(runtime: string, listing: string) {
  const file = join(bin, `${runtime}.listing`);
  await writeFile(file, listing);
  return `cat "${file}"`;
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
  return {
    exitCode: await child.exited,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  };
}

async function calls(): Promise<string[]> {
  try {
    return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function expectNoControls(text: string) {
  expect(text.includes(ESC)).toBe(false);
  expect(text.includes(BEL)).toBe(false);
}

test("a failing list's stderr reaches neither --plain nor --json with a line break, ANSI or a control byte", async () => {
  await fake("claude", {
    list: `printf 'boom\\n\\033[31mforged-record x\\033[0m\\007' >&2\nexit 1`,
  });
  const plain = await quest(
    "agents",
    "--check",
    "--target",
    "claude",
    "--plain",
  );
  expectNoControls(plain.stdout);
  // The runtime's second stderr line must not become a record of its own.
  expect(plain.stdout).not.toMatch(/^forged-record/m);
  const json = JSON.parse(
    (await quest("agents", "--check", "--target", "claude", "--json")).stdout,
  );
  expect(json.data.plugin).toMatchObject({ state: "not-detectable" });
  expect(json.data.plugin.reason).toBe(
    "claude plugin list exited 1: boom forged-record x",
  );
});

test("a version carrying a line break and an escape sequence is printed as one clean line", async () => {
  await fake("codex", {
    list: await listingFrom(
      "codex",
      JSON.stringify({
        installed: [
          {
            pluginId: "opum-tasks@opum",
            enabled: true,
            version: `0.1\n${ESC}[2Jforged`,
          },
        ],
        available: [],
      }),
    ),
  });
  const plain = await quest(
    "agents",
    "--check",
    "--target",
    "codex",
    "--plain",
  );
  expectNoControls(plain.stdout);
  expect(plain.stdout).not.toMatch(/^.*\[2J/m);
  const json = JSON.parse(
    (await quest("agents", "--check", "--target", "codex", "--json")).stdout,
  );
  expect(json.data.plugin).toMatchObject({
    state: "installed",
    version: "0.1 forged",
  });
});

// QCLI-383 corrected the next two cases, which QCLI-380 wrote to pin an
// UNSCOPED enable remedy and an UNSCOPED update. Ruling 26 (iii): a command
// without --scope acts at Claude's default scope, which may be a different row
// from the one that decided the state, so an unnamable scope gets no command
// at all. lore-cli fixed the same in 46133fc0 (LCLI-593 review finding b).
test("a scope that is not a plain token never reaches a printed remedy", async () => {
  await fake("claude", {
    list: await listingFrom(
      "claude",
      JSON.stringify([
        {
          id: "opum-tasks@opum",
          scope: "user; touch /tmp/pwned",
          enabled: false,
          version: "1",
        },
      ]),
    ),
  });
  const json = JSON.parse(
    (await quest("agents", "--check", "--target", "claude", "--json")).stdout,
  );
  expect(json.data.plugin).toMatchObject({
    state: "disabled",
    remedy: unnamableScopeRemedy,
  });
  expect(json.data.plugin.remedy).not.toContain("claude plugin enable");
});

test("a scope that is not a plain token never reaches the update's argv", async () => {
  await fake("claude", {
    list: await listingFrom(
      "claude",
      JSON.stringify([
        {
          id: "opum-tasks@opum",
          scope: "user --dangerous",
          enabled: true,
          version: "1",
        },
      ]),
    ),
  });
  const json = JSON.parse(
    (
      await quest(
        "agents",
        "--update-instructions",
        "--target",
        "claude",
        "--json",
      )
    ).stdout,
  );
  expect(json.data.plugin).toMatchObject({
    state: "installed",
    update: "not-run",
    updateDetail: "the deciding scope could not be named in a command",
    remedy: unnamableScopeRemedy,
  });
  expect(json.data.plugin.updateOk).toBeUndefined();
  expect(await calls()).toEqual(["claude plugin list --json"]);
});

test("an installed row with an unnamable scope gets the prose remedy from --check", async () => {
  await fake("claude", {
    list: await listingFrom(
      "claude",
      JSON.stringify([
        {
          id: "opum-tasks@opum",
          scope: "user --dangerous",
          enabled: true,
          version: "1",
        },
      ]),
    ),
  });
  const json = JSON.parse(
    (await quest("agents", "--check", "--target", "claude", "--json")).stdout,
  );
  expect(json.data.plugin).toMatchObject({
    state: "installed",
    remedy: unnamableScopeRemedy,
  });
  expect(await calls()).toEqual(["claude plugin list --json"]);
});

test("the unnamable-scope remedy is lore-cli's at 46133fc0 with the names swapped", () => {
  // lore-cli src/core/agent-plugins.ts:140 at 46133fc0, LORE_PLUGIN_ID
  // expanded. Ruling (d): the two CLIs print the same prose.
  const lore =
    "the Claude scope that decided this state cannot be named safely in a command, so lore prints none: run `claude plugin list --json`, find the opum-lore@opum row that applies to this project, and act on it with that row's own --scope";
  expect(unnamableScopeRemedy).toBe(
    lore
      .replace("opum-lore@opum", "opum-tasks@opum")
      .replace("so lore", "so opum-tasks"),
  );
});

test("a plain-token scope still reaches the remedy and the update", async () => {
  await fake("claude", {
    list: await listingFrom(
      "claude",
      JSON.stringify([
        { id: "opum-tasks@opum", scope: "user", enabled: true, version: "1" },
      ]),
    ),
  });
  await quest(
    "agents",
    "--update-instructions",
    "--target",
    "claude",
    "--json",
  );
  expect(await calls()).toEqual([
    "claude plugin list --json",
    "claude plugin update opum-tasks@opum --scope user",
  ]);
});

test("a listing past 1 MiB is not read further and is not-detectable", async () => {
  await fake("claude", {
    list: `head -c 2097152 /dev/zero | tr '\\000' ' '\necho '[]'`,
  });
  const json = JSON.parse(
    (await quest("agents", "--check", "--target", "claude", "--json")).stdout,
  );
  expect(json.data.plugin).toMatchObject({
    state: "not-detectable",
    reason: "claude plugin list --json printed more than 1048576 bytes.",
  });
});

test("an update printing past 1 MiB is a failed update, and its detail is one clean line", async () => {
  await fake("claude", {
    list: await listingFrom(
      "claude",
      JSON.stringify([
        { id: "opum-tasks@opum", scope: "user", enabled: true, version: "1" },
      ]),
    ),
    other: `head -c 2097152 /dev/zero | tr '\\000' 'x'`,
  });
  const result = await quest(
    "agents",
    "--update-instructions",
    "--target",
    "claude",
    "--json",
  );
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.plugin).toMatchObject({
    update: "ran",
    updateOk: false,
    updateDetail:
      "claude plugin update opum-tasks@opum --scope user printed more than 1048576 bytes.",
  });
});

test("a failed update's runtime output is one clean line in updateDetail", async () => {
  await fake("claude", {
    list: await listingFrom(
      "claude",
      JSON.stringify([
        { id: "opum-tasks@opum", scope: "user", enabled: true, version: "1" },
      ]),
    ),
    other: `printf 'nope\\n\\033]0;title\\007\\033[1mbold\\033[0m' >&2\nexit 3`,
  });
  const plain = await quest(
    "agents",
    "--update-instructions",
    "--target",
    "claude",
    "--plain",
  );
  expectNoControls(plain.stdout);
  const json = JSON.parse(
    (
      await quest(
        "agents",
        "--update-instructions",
        "--target",
        "claude",
        "--json",
      )
    ).stdout,
  );
  expect(json.data.plugin.updateDetail).toBe(
    "claude plugin update opum-tasks@opum --scope user exited 3: nope bold",
  );
});

test("printable: CSI, OSC and two-byte escapes, C0 and C1 controls, and line separators", () => {
  expect(printable(`a${ESC}[1;31mb${ESC}[0m`)).toBe("ab");
  expect(printable(`a${ESC}]0;title${BEL}b`)).toBe("ab");
  expect(printable(`a${ESC}]8;;http://x${ESC}\\b`)).toBe("ab");
  expect(printable(`a${ESC}Mb`)).toBe("ab");
  expect(printable("a\u0000\u0008\u007f\u009bb")).toBe("ab");
  expect(printable("a\r\n\tb c")).toBe("a b c");
  expect(printable("  plain text  ")).toBe("plain text");
});

test("printable matches lore-cli dc09ca98 on the edge cases where a looser regex would differ", () => {
  // Outputs taken from lore-cli's stripAnsiAndControls, not re-derived.
  expect(printable(`v1${ESC}`)).toBe("v1");
  // An unterminated OSC loses only its ESC; the text after it survives.
  expect(printable(`v1${ESC}]0;title then text`)).toBe("v10;title then text");
  expect(printable(`v1${ESC}]0;title${ESC}[31mred`)).toBe("v10;titlered");
  expect(printable(`a${ESC}7b`)).toBe("ab");
  expect(printable(`a${ESC}cb`)).toBe("ab");
  expect(printable(`a${ESC}(0b`)).toBe("a0b");
  expect(printable(`a${ESC}[31`)).toBe("a31");
  expect(printable("a\u009b31mb")).toBe("a31mb");
  // Removing a control byte between two spaces must not leave a double space.
  expect(printable("a \u0000 b")).toBe("a b");
});

/** The adapter alone, so a runtime that keeps running can be timed. */
function adapter() {
  return new CliAgentPluginPort(root, {
    env: { PATH: `${bin}:/usr/bin:/bin` },
    listTimeoutMs: 20_000,
  });
}

test("the cap stops a runtime that keeps running, on stdout or on stderr, so quest exits instead of waiting it out", async () => {
  // Times the real CLI's EXIT: without the kill and the reader cancel the
  // adapter's promise still settles at once, but the process waits out the
  // runtime (QCLI-380 review, finding 1).
  for (const stream of ["", " >&2"]) {
    await fake("claude", {
      list: `head -c 2097152 /dev/zero${stream}\nsleep 8`,
    });
    const started = Date.now();
    const result = await quest(
      "agents",
      "--check",
      "--target",
      "claude",
      "--json",
    );
    const elapsed = Date.now() - started;
    expect({
      stream,
      plugin: JSON.parse(result.stdout).data.plugin,
    }).toMatchObject({
      stream,
      plugin: {
        state: "not-detectable",
        reason: "claude plugin list --json printed more than 1048576 bytes.",
      },
    });
    expect({ stream, fast: elapsed < 4000 }).toEqual({ stream, fast: true });
  }
}, 40_000);

test("output of exactly 1 MiB is still read", async () => {
  await fake("claude", {
    list: `head -c 1048574 /dev/zero | tr '\\000' ' '\nprintf '[]'`,
  });
  expect(await adapter().list("claude")).toEqual({
    kind: "listed",
    plugins: [],
  });
});

import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyQuestAgentInstructions,
  questAgentInstructions,
  questSkillDoc,
} from "../src/application/agents/agent-instructions.ts";
import { questGuides } from "../src/application/agents/guides.ts";
import { manifestCommandsFor } from "../src/application/command-contract.ts";
import { LEGACY_ALIAS_MARKER } from "../src/application/legacy-alias.ts";
import { runCommand } from "./helpers/spawn.ts";

/**
 * OTSK-709 / DEC-317 (a70): whoever installs only the new packages and the
 * plugins can do everything the shipped skills, managed blocks and README
 * tell them to do. Those fixed texts name `opum-tasks`, carry one fallback
 * line for `@opum-ai/quest`'s `quest`, and name no command that does not
 * exist. What a program prints follows the name it was started under.
 */

const ROOT = new URL("..", import.meta.url).pathname;
const MAIN = join(ROOT, "src/cli/main.ts");
const FALLBACK =
  "If `opum-tasks` is not found, use `quest` in its place: that is the command name of the older package, `@opum-ai/quest`.";
const OLD_COMMAND =
  /(?<![\w@/.-])quest (?=(?:--?version\b|manifest\b|help\b|init\b|instructions\b|agents\b|completion\b|migrate\b|migration\b|task\b|search\b|draft\b|milestone\b|decision\b|question\b|overview\b|board\b|doctor\b|check\b|cleanup\b|browser\b))/g;
const COMMAND_VERBS =
  "(?:--?version\\b|manifest\\b|help\\b|init\\b|instructions\\b|agents\\b|completion\\b|migrate\\b|migration\\b|task\\b|search\\b|draft\\b|milestone\\b|decision\\b|question\\b|overview\\b|board\\b|doctor\\b|check\\b|cleanup\\b|browser\\b)";
const COMMAND_NAMES = new Set<string>(
  manifestCommandsFor(false).map((entry) => entry.name),
);
const ALL_COMMAND_PATHS = new Set<string>(
  manifestCommandsFor(true).map((entry) => entry.name),
);
const COMMAND_ROOTS = new Set<string | undefined>(
  manifestCommandsFor(true).map((entry) => entry.name.split(" ")[0]),
);
const FIXED_THREE_COMMAND_PHRASES = [
  "`opum-tasks migrate` (or `opum tasks migrate`, or `quest migrate`)",
  "`opum-tasks init` (or `opum tasks init`, or `quest init`)",
];
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function cli(...args: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...args], { cwd: ROOT });
}

function cleanEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPUM_TASKS_AGENT_PLUGINS: "off",
  };
  delete env.OPUM_TASKS_TASK_STORE;
  delete env.QUEST_TASK_STORE;
  return env;
}

interface NamedCommand {
  readonly span: string;
  readonly commands: readonly string[];
}

function manifestPrefix(
  tokens: readonly string[],
  names: ReadonlySet<string>,
): string | undefined {
  for (let length = Math.min(tokens.length, 4); length >= 1; length -= 1) {
    const candidate = tokens.slice(0, length).join(" ");
    if (names.has(candidate)) return candidate;
  }
  return undefined;
}

function resolvedPaths(
  tokens: readonly string[],
): readonly string[] | undefined {
  const match = manifestPrefix(tokens, ALL_COMMAND_PATHS);
  if (match !== undefined) return [match];
  const prefix = `${tokens.join(" ")} `;
  const family = [...ALL_COMMAND_PATHS].filter((name) =>
    name.startsWith(prefix),
  );
  return family.length > 0 ? family : undefined;
}

/** Every manifest command path a mention names, or undefined when one of
 * its command paths is not a real command. */
function commandPathsIn(
  rest: string,
  slashShorthand: boolean,
): readonly string[] | undefined {
  const tokens = rest.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return undefined;
  if (!slashShorthand) return resolvedPaths(tokens);
  const slash = tokens.findIndex((token) => token.includes("/"));
  const candidates =
    slash < 0
      ? [tokens]
      : (tokens[slash] ?? "")
          .split("/")
          .map((part) => [
            ...tokens.slice(0, slash),
            part,
            ...tokens.slice(slash + 1),
          ]);
  const resolved: string[] = [];
  for (const candidate of candidates) {
    if (candidate.some((token) => token.length === 0)) return undefined;
    const paths = resolvedPaths(candidate);
    if (paths === undefined) return undefined;
    resolved.push(...paths);
  }
  return resolved;
}

/**
 * Every command named in `text`: an `opum-tasks <command>` span or line, and a
 * bare command-table span such as the overview guide's browser row. Spans may
 * wrap across a line break, and a command may continue a line with a trailing
 * backslash. Each mention is compared against the manifest as its WHOLE
 * command path, not only its first word.
 */
function namedCommandsIn(text: string): readonly NamedCommand[] {
  const found: NamedCommand[] = [];
  const withoutFallback = text
    .replaceAll("\r\n", "\n")
    .replaceAll(FALLBACK, "");
  const withoutFences = withoutFallback.replace(
    /^ *```[a-zA-Z]*\r?\n[\s\S]*?^ *```[ \t]*$/gm,
    "",
  );
  for (const span of withoutFences.matchAll(/`([^`]+)`/g)) {
    const content = (span[1] ?? "").replace(/\s+/g, " ").trim();
    if (content.length === 0) continue;
    if (content.startsWith("opum-tasks ")) {
      const rest = content.slice("opum-tasks ".length);
      found.push({
        span: content,
        commands: commandPathsIn(rest, false) ?? [rest],
      });
      continue;
    }
    const tokens = content.split(/\s+/).filter((token) => token.length > 0);
    if (!COMMAND_ROOTS.has(tokens[0] ?? "")) continue;
    const paths = commandPathsIn(content, true);
    if (paths !== undefined) {
      found.push({ span: content, commands: paths });
      continue;
    }
    if (tokens.length === 1) continue;
    const before = withoutFences.slice(
      Math.max(0, (span.index ?? 0) - 12),
      span.index ?? 0,
    );
    if (/\bno\s+$/u.test(before)) continue;
    found.push({ span: content, commands: [content] });
  }
  const joined = withoutFallback.replace(/\\\r?\n[ \t]*/g, " ");
  for (const line of joined.split("\n")) {
    const trimmed = line.trim();
    if (
      !trimmed.startsWith("opum-tasks ") &&
      !trimmed.startsWith("$ opum-tasks ")
    )
      continue;
    const span = trimmed.replace(/^\$ /, "");
    const rest = span.slice("opum-tasks ".length);
    found.push({ span, commands: commandPathsIn(rest, false) ?? [rest] });
  }
  return found;
}

async function fixedTexts(): Promise<readonly [string, string][]> {
  const skillPaths = [
    join(ROOT, "skills", "tasks", "SKILL.md"),
    join(ROOT, "skills", "migrate-from-backlog", "SKILL.md"),
  ];
  const texts: [string, string][] = [];
  for (const path of skillPaths)
    texts.push([path.slice(ROOT.length), await readFile(path, "utf8")]);
  for (const target of ["claude", "codex", "antigravity"] as const)
    texts.push([
      `managed block (${target})`,
      applyQuestAgentInstructions("", target),
    ]);
  texts.push(["generated skill (repo)", questSkillDoc("repo")]);
  texts.push(["generated skill (plugin)", questSkillDoc("plugin")]);
  const claude = await readFile(join(ROOT, "CLAUDE.md"), "utf8");
  const block = claude.match(
    /<!-- quest:agent-instructions:begin -->[\s\S]*?<!-- quest:agent-instructions:end -->/u,
  )?.[0];
  expect(block).toBeDefined();
  texts.push(["CLAUDE.md managed block", block ?? ""]);
  texts.push([
    join(ROOT, "README.md"),
    await readFile(join(ROOT, "README.md"), "utf8"),
  ]);
  return texts;
}

test("fixed texts name opum-tasks, carry the fallback line, and never start a command with quest or name an unknown command", async () => {
  const texts = await fixedTexts();
  expect(texts.length).toBeGreaterThanOrEqual(4);
  const oldCommands: string[] = [];
  const unknownCommands: string[] = [];
  let foundCommands = 0;
  for (const [source, text] of texts) {
    expect({ source, fallback: text.includes(FALLBACK) }).toEqual({
      source,
      fallback: true,
    });
    for (const line of text.split("\n")) {
      const withoutFallback = line.replaceAll(FALLBACK, "");
      for (const match of withoutFallback.matchAll(OLD_COMMAND))
        oldCommands.push(`${source}: ${line}`);
    }
    for (const { span, commands } of namedCommandsIn(text)) {
      const real = commands.filter((command) => !command.startsWith("-"));
      if (real.length === 0) continue;
      foundCommands += 1;
      for (const command of real)
        if (!COMMAND_NAMES.has(command))
          unknownCommands.push(`${source}: ${span}`);
    }
  }
  // Non-vacuity: the extractor has to have seen commands to clear them.
  expect(foundCommands).toBeGreaterThan(0);
  expect(oldCommands).toEqual([]);
  expect(unknownCommands).toEqual([]);
});

test("guides and printed help name only commands the non-legacy manifest declares", () => {
  const help = cli("help", "--plain");
  expect(help.exitCode).toBe(0);
  const texts: [string, string][] = [
    ...questGuides.map((guide): [string, string] => [
      `guide (${guide.name})`,
      guide.content,
    ]),
    ["help (fresh)", help.stdout],
  ];
  const unknownCommands: string[] = [];
  for (const [source, text] of texts) {
    let found = 0;
    for (const { span, commands } of namedCommandsIn(text)) {
      const real = commands.filter((command) => !command.startsWith("-"));
      if (real.length === 0) continue;
      found += 1;
      for (const command of real)
        if (!COMMAND_NAMES.has(command))
          unknownCommands.push(`${source}: ${span}`);
    }
    expect({ source, found: found > 0 }).toEqual({ source, found: true });
  }
  expect(unknownCommands).toEqual([]);
});

test("every mention of .quest in the texts frames it as an older or legacy workspace, never as a path to create", async () => {
  const texts = await fixedTexts();
  const problems: string[] = [];
  let mentions = 0;
  for (const [source, text] of texts) {
    const normalized = text.replace(/\s+/g, " ");
    for (const match of normalized.matchAll(/\.quest\b/g)) {
      mentions += 1;
      const index = match.index ?? 0;
      const context = normalized.slice(Math.max(0, index - 100), index + 100);
      if (!/(?:older|legacy|migrat)/iu.test(context))
        problems.push(`${source}: ...${context}...`);
    }
  }
  expect(mentions).toBeGreaterThan(0);
  expect(problems).toEqual([]);
});

test("the overview guide names browser only when the program was started as quest", () => {
  const fresh = cli("instructions", "overview", "--json");
  expect(fresh.exitCode).toBe(0);
  expect(JSON.parse(fresh.stdout).data.content).not.toContain("`browser`");

  const alias = cli(LEGACY_ALIAS_MARKER, "instructions", "overview", "--json");
  expect(alias.exitCode).toBe(0);
  expect(JSON.parse(alias.stdout).data.content).toContain("`browser`");
});

test("every relative link in the README points at a file that exists", async () => {
  const readme = await readFile(join(ROOT, "README.md"), "utf8");
  const missing: string[] = [];
  let checked = 0;
  for (const match of readme.matchAll(
    /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
  )) {
    const target = match[1] ?? "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
    const path = target.split("#")[0] ?? "";
    if (path.length === 0) continue;
    checked += 1;
    if (!existsSync(join(ROOT, path))) missing.push(target);
  }
  expect(checked).toBeGreaterThan(0);
  expect(missing).toEqual([]);
});

test("both generated skill variants and both shipped skills carry the fallback line", () => {
  for (const doc of [questSkillDoc("repo"), questSkillDoc("plugin")])
    expect(doc).toContain(FALLBACK);
});

test("printed help follows the name the program was started under", () => {
  const fresh = cli("help", "init", "--plain");
  expect(fresh.exitCode).toBe(0);
  expect(fresh.stdout).toContain("usage: opum-tasks init");
  expect(fresh.stdout).not.toContain("usage: quest init");

  const alias = cli(LEGACY_ALIAS_MARKER, "help", "init", "--plain");
  expect(alias.exitCode).toBe(0);
  expect(alias.stdout).toContain("usage: quest init");
  expect(alias.stdout).not.toContain("usage: opum-tasks init");
});

test("shell completion registers for the name the program was started under", () => {
  const fresh = cli("completion", "bash", "--json");
  expect(fresh.exitCode).toBe(0);
  expect(JSON.parse(fresh.stdout).data.script).toEndWith("' opum-tasks");

  const alias = cli(LEGACY_ALIAS_MARKER, "completion", "bash", "--json");
  expect(alias.exitCode).toBe(0);
  expect(JSON.parse(alias.stdout).data.script).toEndWith("' quest");
});

test("the generated block is fixed text and does not follow the started name", () => {
  const fresh = cli("instructions", "--json");
  expect(fresh.exitCode).toBe(0);
  expect(JSON.parse(fresh.stdout).data.content).toBe(questAgentInstructions);
  const alias = cli(LEGACY_ALIAS_MARKER, "instructions", "--json");
  expect(alias.exitCode).toBe(0);
  const aliasBlock = JSON.parse(alias.stdout).data.content as string;
  expect(aliasBlock).toBe(questAgentInstructions);
  expect(aliasBlock).toContain("`opum-tasks manifest --json`");
  expect(aliasBlock).not.toContain("`quest manifest --json`");
});

function wrongNameMentions(text: string, wrong: string): readonly string[] {
  let normalized = text.replace(/\s+/g, " ");
  for (const phrase of FIXED_THREE_COMMAND_PHRASES)
    normalized = normalized.replaceAll(phrase, "");
  const pattern = new RegExp(
    `(?<![\\w@/.-])${wrong} (?=${COMMAND_VERBS})`,
    "g",
  );
  return [...normalized.matchAll(pattern)].map((match) => match[0]);
}

test("no printed text names the other command under either started name", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk709-hints-"));
  roots.push(root);
  const actor = ["--actor", "tester", "--actor-kind", "human"] as const;
  const run = (argv: readonly string[]) =>
    runCommand([process.execPath, MAIN, ...argv], {
      cwd: root,
      env: cleanEnv(),
    });
  const seed = (argv: readonly string[]) => {
    const result = run(argv);
    expect({ argv, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
      argv,
      exitCode: 0,
      stderr: "",
    });
  };
  runCommand(["git", "init", "-q"], { cwd: root });
  runCommand(["git", "config", "user.email", "otsk709@example.test"], {
    cwd: root,
  });
  runCommand(["git", "config", "user.name", "OTSK 709"], { cwd: root });
  seed(["init", "--json"]);
  for (const id of ["T-1", "T-2"])
    seed(["task", "create", `Task ${id}`, "--id", id, ...actor, "--json"]);
  seed(["task", "edit", "T-2", "--status", "In Progress", ...actor]);
  seed(["task", "pause", "T-2", ...actor]);
  runCommand(["git", "add", "-A"], { cwd: root });
  runCommand(["git", "commit", "-q", "-m", "seed"], { cwd: root });

  const failingCalls: readonly (readonly string[])[] = [
    [
      "task",
      "create",
      "Missing parent",
      "--parent",
      "T-404",
      ...actor,
      "--json",
    ],
    ["task", "create", "Duplicate", "--id", "T-1", ...actor, "--json"],
    ["task", "complete", "T-2", ...actor, "--json"],
    [
      "task",
      "edit",
      "T-1",
      "--if-revision",
      "stale-revision",
      "--add-label",
      "probe",
      ...actor,
      "--json",
    ],
    ["task", "create", "Bad type", "--type", "not-a-type", ...actor, "--json"],
    ["task", "block", "T-1", "--reason", "why", "--json"],
    [
      "task",
      "close",
      "T-1",
      "--resolution",
      "duplicate",
      "--survivor",
      "T-404",
      ...actor,
      "--json",
    ],
    ["task", "view", "T-1", "--ref", "no-such-ref", "--json"],
    ["task", "view", "T-404", "--ref", "HEAD", "--json"],
    ["init", "--json"],
    [
      "agents",
      "--check",
      "--require-installed",
      "--target",
      "claude",
      "--json",
    ],
    ["task", "list", "--across-refs", "--json"],
  ];

  let freshMentions = 0;
  let aliasMentions = 0;
  const problems: string[] = [];
  const outputs: [string, string][] = [];
  for (const argv of failingCalls) {
    const fresh = run(argv);
    if (fresh.exitCode === 0)
      problems.push(`fresh ${argv.join(" ")} unexpectedly succeeded`);
    const alias = runCommand(
      [process.execPath, MAIN, LEGACY_ALIAS_MARKER, ...argv],
      { cwd: root, env: cleanEnv() },
    );
    if (alias.exitCode !== fresh.exitCode)
      problems.push(
        `exit codes differ for ${argv.join(" ")}: ${fresh.exitCode} vs ${alias.exitCode}`,
      );
    const freshText = `${fresh.stdout}${fresh.stderr}`;
    const aliasText = `${alias.stdout}${alias.stderr}`;
    outputs.push([`fresh ${argv.join(" ")}`, freshText]);
    outputs.push([`alias ${argv.join(" ")}`, aliasText]);
    for (const mention of wrongNameMentions(freshText, "quest"))
      problems.push(`fresh ${argv.join(" ")} names ${mention}`);
    for (const mention of wrongNameMentions(aliasText, "opum-tasks"))
      problems.push(`alias ${argv.join(" ")} names ${mention}`);
    freshMentions += [
      ...freshText.matchAll(
        new RegExp(`(?<![\\w@/.-])opum-tasks (?=${COMMAND_VERBS})`, "g"),
      ),
    ].length;
    aliasMentions += [
      ...aliasText.matchAll(
        new RegExp(`(?<![\\w@/.-])quest (?=${COMMAND_VERBS})`, "g"),
      ),
    ].length;
  }
  // Non-vacuity: the failing calls printed commands under both names.
  expect(freshMentions).toBeGreaterThan(0);
  expect(aliasMentions).toBeGreaterThan(0);
  expect(problems).toEqual([]);
  for (const [source, text] of outputs) {
    const normalized = text.replace(/\s+/g, " ");
    for (const match of normalized.matchAll(/\.quest\b/g)) {
      const index = match.index ?? 0;
      const context = normalized.slice(Math.max(0, index - 100), index + 100);
      if (!/(?:older|legacy|migrat)/iu.test(context))
        problems.push(`${source}: .quest framed as new in ...${context}...`);
    }
  }
  expect(problems).toEqual([]);
}, 60_000);

test("drift messages and leftover-skill hints follow the started name", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk709-drift-"));
  roots.push(root);
  runCommand(["git", "init", "-q"], { cwd: root });
  const seed = runCommand([process.execPath, MAIN, "init", "--json"], {
    cwd: root,
    env: cleanEnv(),
  });
  expect(seed.exitCode).toBe(0);
  await writeFile(
    join(root, "CLAUDE.md"),
    "before\n<!-- quest:agent-instructions:begin -->\nold\n<!-- quest:agent-instructions:end -->\nafter\n",
  );
  const drift = (alias: boolean) =>
    runCommand(
      [
        process.execPath,
        MAIN,
        ...(alias ? [LEGACY_ALIAS_MARKER] : []),
        "agents",
        "--check",
        "--target",
        "claude",
        "--json",
      ],
      { cwd: root, env: cleanEnv() },
    );
  const freshDrift = drift(false);
  expect(freshDrift.exitCode).toBe(6);
  expect(freshDrift.stderr).toContain(
    "opum-tasks agents --update-instructions --target claude",
  );
  const aliasDrift = drift(true);
  expect(aliasDrift.exitCode).toBe(6);
  expect(aliasDrift.stderr).toContain(
    "quest agents --update-instructions --target claude",
  );
  expect(wrongNameMentions(freshDrift.stderr, "quest")).toEqual([]);
  expect(wrongNameMentions(aliasDrift.stderr, "opum-tasks")).toEqual([]);

  await rm(join(root, "CLAUDE.md"));
  await mkdir(join(root, ".claude", "skills", "quest"), { recursive: true });
  await writeFile(
    join(root, ".claude", "skills", "quest", "SKILL.md"),
    "old copy\n",
  );
  const freshLeftover = drift(false);
  expect(freshLeftover.exitCode).toBe(6);
  expect(freshLeftover.stderr).toContain("opum-tasks now writes its");
  const aliasLeftover = drift(true);
  expect(aliasLeftover.exitCode).toBe(6);
  expect(aliasLeftover.stderr).toContain("quest now writes its");
});

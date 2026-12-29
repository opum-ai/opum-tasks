import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandContract, readCommands } from "../scripts/command-words.mjs";
import {
  applyQuestAgentInstructions,
  questAgentInstructions,
  questSkillDoc,
} from "../src/application/agents/agent-instructions.ts";
import { questGuides } from "../src/application/agents/guides.ts";
import {
  manifestCommandsFor,
  manifestResult,
} from "../src/application/command-contract.ts";
import { commandHelp } from "../src/application/command-help.ts";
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
const README_FALLBACK =
  "If you have the older package `@opum-ai/quest`, its command name is `quest`.";
const OLD_COMMAND =
  /(?<![\w@/.-])quest (?=(?:--?version\b|manifest\b|help\b|init\b|instructions\b|agents\b|completion\b|migrate\b|migration\b|task\b|search\b|draft\b|milestone\b|decision\b|question\b|overview\b|board\b|doctor\b|check\b|cleanup\b|browser\b))/g;
const COMMAND_VERBS =
  "(?:--?version\\b|manifest\\b|help\\b|init\\b|instructions\\b|agents\\b|completion\\b|migrate\\b|migration\\b|task\\b|search\\b|draft\\b|milestone\\b|decision\\b|question\\b|overview\\b|board\\b|doctor\\b|check\\b|cleanup\\b|browser\\b)";

/** The path words of a manifest command name: options and placeholders are not part of it. */
function commandPathOf(name: string): string {
  const words: string[] = [];
  for (const token of name.trim().split(/\s+/u)) {
    if (/^[a-z][a-z0-9-]*$/u.test(token)) words.push(token);
    else break;
  }
  return words.join(" ");
}

const COMMAND_PATHS = new Set(
  manifestCommandsFor(false)
    .map((entry) => commandPathOf(entry.name))
    .filter((path) => path.length > 0),
);
/** The contract of every command, the legacy-only ones included. */
const CONTRACT = commandContract(
  manifestResult(undefined, true).data.commands,
  Object.values(commandHelp).map((help) => help.usage),
  questGuides.map((guide) => guide.name),
);
const ALL_COMMAND_ROOTS = new Set(
  [...CONTRACT.paths].map((path) => path.split(" ")[0] ?? ""),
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
  readonly command: string;
  /** Why some word of the command does not exist, or null. */
  readonly refusal: string | null;
}

/** The commands named after `opum-tasks `, with every word and option read. */
function fromOpumSpan(content: string): readonly NamedCommand[] {
  const rest = content.slice("opum-tasks ".length);
  const reads = readCommands(rest, CONTRACT);
  if (reads.length === 0) {
    return [
      {
        span: content,
        command: rest.trim().split(/\s+/u)[0] ?? "",
        refusal: null,
      },
    ];
  }
  return reads.map((read) => ({
    span: content,
    command: read.path,
    refusal: read.refusal,
  }));
}

/**
 * Commands a bare command-table span names, including the slash shorthand
 * (`draft create/list/view`). A span counts when it begins with a command or a
 * command group; a legacy-only row such as `browser` is still collected and
 * later rejected against the non-legacy set. A group word on its own is a noun.
 */
function bareCommands(content: string): readonly NamedCommand[] {
  const tokens = content.replace(/\s+/gu, " ").trim().split(" ");
  const first = tokens[0] ?? "";
  if (!ALL_COMMAND_ROOTS.has(first)) return [];
  if (tokens.length === 1 && !CONTRACT.paths.has(first)) return [];
  let spans: string[] = [""];
  for (const token of tokens) {
    const parts = /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)+$/u.test(token)
      ? token.split("/")
      : [token];
    spans = spans.flatMap((span) => parts.map((part) => `${span} ${part}`));
  }
  return spans.flatMap((span) =>
    readCommands(span, CONTRACT).map((read) => ({
      span: content,
      command: read.path,
      refusal: read.refusal,
    })),
  );
}

/**
 * Every command named in `text`: an `opum-tasks <command>` span or line, and a
 * bare command-table span such as the overview guide's browser row. Spans may
 * wrap across a line break, and a command may continue a line with a trailing
 * backslash. A bare span after "no " that names no command says just that, and
 * is not reported.
 */
function namedCommandsIn(text: string): readonly NamedCommand[] {
  const found: NamedCommand[] = [];
  const withoutFallback = text
    .replaceAll("\r\n", "\n")
    .replaceAll(FALLBACK, "")
    .replaceAll(README_FALLBACK, "");
  const withoutFences = withoutFallback.replace(
    /^ *```[a-zA-Z]*\n[\s\S]*?^ *```[ \t]*$/gmu,
    "",
  );
  for (const match of withoutFences.matchAll(/(?<!`)`([^`]+)`(?!`)/gu)) {
    const raw = match[1] ?? "";
    const content = raw.replace(/\s+/gu, " ").trim();
    if (content.startsWith("opum-tasks ")) {
      found.push(...fromOpumSpan(content));
      continue;
    }
    const named = bareCommands(content);
    const before = withoutFences.slice(
      Math.max(0, match.index - 12),
      match.index,
    );
    const unknown = named.some(
      ({ command, refusal }) => refusal !== null || !COMMAND_PATHS.has(command),
    );
    if (unknown && /\bno\s+$/u.test(before)) continue;
    found.push(...named);
  }
  const lines = withoutFallback.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    let raw = lines[index] ?? "";
    while (raw.trimEnd().endsWith("\\") && index + 1 < lines.length) {
      index += 1;
      raw = `${raw.trimEnd().slice(0, -1)} ${lines[index] ?? ""}`;
    }
    const trimmed = raw.trim();
    const line = trimmed.startsWith("$ ") ? trimmed.slice(2).trim() : trimmed;
    if (line.startsWith("opum-tasks ")) {
      found.push(...fromOpumSpan(line.replace(/\s+/gu, " ")));
    }
  }
  return found;
}

async function fixedTexts(): Promise<readonly [string, string][]> {
  const skillPaths = [
    join(ROOT, "plugin", "skills", "tasks", "SKILL.md"),
    join(ROOT, "plugin", "skills", "migrate-from-backlog", "SKILL.md"),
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
    const fallback =
      source === join(ROOT, "README.md") ? README_FALLBACK : FALLBACK;
    expect({ source, fallback: text.includes(fallback) }).toEqual({
      source,
      fallback: true,
    });
    const withoutFallback = text
      .replaceAll(FALLBACK, "")
      .replaceAll(README_FALLBACK, "");
    // Whitespace is collapsed so a command split over two lines still reads.
    const flat = withoutFallback.replace(/\s+/gu, " ");
    for (const match of flat.matchAll(OLD_COMMAND))
      oldCommands.push(
        `${source}: ${flat.slice(Math.max(0, match.index - 40), match.index + 60)}`,
      );
    for (const { span, command, refusal } of namedCommandsIn(text)) {
      if (command.startsWith("-")) continue;
      foundCommands += 1;
      if (!COMMAND_PATHS.has(command) || refusal !== null)
        unknownCommands.push(`${source}: ${span}`);
    }
  }
  // Non-vacuity: the extractor has to have seen commands to clear them.
  expect(foundCommands).toBeGreaterThan(0);
  expect(oldCommands).toEqual([]);
  expect(unknownCommands).toEqual([]);
});

test("command paths are compared whole, without arguments, options or placeholders", () => {
  const commandsOf = (span: string) =>
    namedCommandsIn(`\`${span}\``)
      .map((entry) => entry.command)
      .filter((command) => command.length > 0);

  expect(commandsOf("opum-tasks task finish")).toEqual(["task finish"]);
  expect(COMMAND_PATHS.has("task finish")).toBe(false);
  expect(commandsOf("opum-tasks task view OTSK-1")).toEqual(["task view"]);
  expect(COMMAND_PATHS.has("task view")).toBe(true);
  expect(commandsOf("opum-tasks task view OTSK-1 --json")).toEqual([
    "task view",
  ]);
  expect(commandsOf("opum-tasks init --reconfigure")).toEqual(["init"]);
  expect(commandsOf("opum-tasks instructions <guide>")).toEqual([
    "instructions",
  ]);
  // A command split over two lines is read too.
  expect(commandsOf("opum-tasks task\nview OTSK-1")).toEqual(["task view"]);
});

/** The refusals for one inline span, a command that is not in the manifest included. */
function refused(span: string): boolean {
  const named = namedCommandsIn(`\`${span}\``);
  expect(named.length).toBeGreaterThan(0);
  return named.some(
    ({ command, refusal }) => refusal !== null || !COMMAND_PATHS.has(command),
  );
}

test("help with a command that does not exist is refused", () => {
  expect(refused("opum-tasks help task finish")).toBe(true);
});

test("a word after a command that takes no argument is refused", () => {
  expect(refused("opum-tasks migrate backlog")).toBe(true);
  expect(refused("opum-tasks task status-flow --json finish")).toBe(true);
});

test("instructions with a guide that does not exist is refused", () => {
  expect(refused("opum-tasks instructions task-creaton")).toBe(true);
});

test("help with a command group passes", () => {
  expect(refused("opum-tasks help migration backlog")).toBe(false);
});

test("help with a command passes", () => {
  expect(refused("opum-tasks help task view")).toBe(false);
});

test("instructions with a guide passes", () => {
  expect(refused("opum-tasks instructions task-creation")).toBe(false);
});

test("a command with an id, options and quoted text passes", () => {
  expect(refused("opum-tasks task view otsk-1 --max-notes 3")).toBe(false);
  expect(refused('opum-tasks task create "<title>" --actor <id>')).toBe(false);
  expect(refused("opum-tasks completion bash")).toBe(false);
});

test("every leftover word is refused, `_` and `/` words included", () => {
  expect(refused("opum-tasks instructions task_creation")).toBe(true);
  expect(refused("opum-tasks help task/finish")).toBe(true);
  expect(refused("opum-tasks task create/edit")).toBe(true);
  expect(refused("opum-tasks task_finish")).toBe(true);
  expect(refused("opum-tasks doctor NOW")).toBe(true);
  expect(refused("opum-tasks task view OTSK-1 finish")).toBe(true);
});

test("an option the command does not have is refused", () => {
  expect(refused("opum-tasks migrate --source backlog")).toBe(true);
  expect(refused("opum-tasks task view OTSK-1 --finish")).toBe(true);
  expect(refused("opum-tasks migrate [--source <path>]")).toBe(true);
});

test("a further command after &&, ||, ; or | is read as well", () => {
  for (const operator of [" && ", " || ", "; ", " | "])
    expect(refused(`opum-tasks migrate${operator}opum-tasks task finish`)).toBe(
      true,
    );
});

test("a right line with options, a pipe, a further command and an id passes", () => {
  expect(
    refused(
      "opum-tasks task view OTSK-1 --json --max-notes=3 | jq .data && opum-tasks migrate --dry-run",
    ),
  ).toBe(false);
  expect(
    refused(
      'opum-tasks task list [--status "To Do"] [--assignee <id> | --unassigned]',
    ),
  ).toBe(false);
});

test("a bare span that begins with a command group and names no command is reported", () => {
  expect(refused("task finish")).toBe(true);
  expect(refused("draft create/finish")).toBe(true);
  expect(namedCommandsIn("`ready work`")).toEqual([]);
  expect(namedCommandsIn("`task`")).toEqual([]);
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
    for (const { span, command, refusal } of namedCommandsIn(text)) {
      if (command.startsWith("-")) continue;
      found += 1;
      if (!COMMAND_PATHS.has(command) || refusal !== null)
        unknownCommands.push(`${source}: ${span}`);
    }
    expect({ source, found: found > 0 }).toEqual({ source, found: true });
  }
  expect(unknownCommands).toEqual([]);
});

test("guides and printed help name quest or lore commands only in the ruled alias spans", () => {
  const help = cli("help", "--plain");
  expect(help.exitCode).toBe(0);
  const texts: [string, string][] = [
    ...questGuides.map((guide): [string, string] => [
      `guide (${guide.name})`,
      guide.content,
    ]),
    ["help (fresh)", help.stdout],
  ];
  // Only the two legacy alias spans Ruling 8 allows in the three-command
  // sentences are permitted, listed by their exact text.
  const RULED_ALIAS_SPANS = new Set(["quest init", "quest migrate"]);
  const spans: string[] = [];
  const unexpected: string[] = [];
  for (const [source, text] of texts) {
    for (const match of text.matchAll(/(?<!`)`([^`]+)`(?!`)/gu)) {
      const span = (match[1] ?? "").replace(/\s+/gu, " ").trim();
      if (!/^(?:quest|lore) /u.test(span)) continue;
      spans.push(span);
      if (!RULED_ALIAS_SPANS.has(span))
        unexpected.push(`${source}: \`${span}\``);
    }
  }
  expect(texts.length, "guides read").toBeGreaterThan(1);
  expect(spans, "alias spans seen").toContain("quest init");
  expect(unexpected).toEqual([]);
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

test("the printed agents remedies run as printed", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk709-remedy-"));
  roots.push(root);
  runCommand(["git", "init", "-q"], { cwd: root });
  const run = (...argv: readonly string[]) =>
    runCommand([process.execPath, MAIN, ...argv], {
      cwd: root,
      env: cleanEnv(),
    });
  expect(run("init", "--skill-source", "none", "--json").exitCode).toBe(0);
  const printedRemedy = (stderr: string) =>
    /`opum-tasks (agents [^`]+)`/u.exec(stderr)?.[1]?.split(" ") ?? [];
  const block = (target: "claude" | "antigravity") =>
    applyQuestAgentInstructions("", target);
  const cases = [
    {
      target: "claude",
      file: "CLAUDE.md",
      content: block("claude"),
      skill: ".claude/skills/tasks",
    },
    {
      target: "antigravity",
      file: "GEMINI.md",
      content: block("antigravity"),
      skill: ".agents/skills/tasks",
    },
    {
      target: "claude",
      file: "CLAUDE.md",
      content: `${block("claude")}<!-- BACKLOG.MD GUIDELINES START -->\nold\n<!-- BACKLOG.MD GUIDELINES END -->\n`,
      skill: undefined,
    },
  ] as const;
  for (const { target, file, content, skill } of cases) {
    await writeFile(join(root, file), content);
    if (skill !== undefined) {
      await mkdir(join(root, skill), { recursive: true });
      await writeFile(join(root, skill, "SKILL.md"), questSkillDoc("repo"));
    }
    const check = () => run("agents", "--check", "--target", target, "--json");
    const drift = check();
    expect(drift.exitCode).toBe(6);
    const remedy = printedRemedy(drift.stderr);
    expect(remedy).toContain("--target");
    expect(remedy).toContain(target);
    expect(run(...remedy).exitCode).toBe(0);
    expect(check().exitCode).toBe(0);
    await rm(join(root, file));
  }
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

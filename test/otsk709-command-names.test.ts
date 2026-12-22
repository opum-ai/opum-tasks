import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { commandContract, readCommand } from "../scripts/command-words.mjs";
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
const OLD_COMMAND =
  /(?<![\w@/.-])quest (?=(?:--?version\b|manifest\b|help\b|init\b|instructions\b|agents\b|completion\b|migrate\b|migration\b|task\b|search\b|draft\b|milestone\b|decision\b|question\b|overview\b|board\b|doctor\b|check\b|cleanup\b|browser\b))/g;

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

function cli(...args: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...args], { cwd: ROOT });
}

interface NamedCommand {
  readonly span: string;
  readonly command: string;
  /** Why some word of the command does not exist, or null. */
  readonly refusal: string | null;
}

/** The command named after `opum-tasks `, with every one of its words read. */
function fromOpumSpan(content: string): NamedCommand {
  const rest = content.slice("opum-tasks ".length);
  const read = readCommand(rest, CONTRACT);
  return {
    span: content,
    command: read?.path ?? rest.trim().split(/\s+/u)[0] ?? "",
    refusal: read?.refusal ?? null,
  };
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
  return spans.flatMap((span) => {
    const read = readCommand(span, CONTRACT);
    return read === null
      ? []
      : [{ span: content, command: read.path, refusal: read.refusal }];
  });
}

/**
 * Every command named in `text`: an `opum-tasks <command>` span or line, and a
 * bare command-table span such as the overview guide's browser row. A command
 * split over two lines is joined before its path is read.
 */
function namedCommandsIn(text: string): readonly NamedCommand[] {
  const found: NamedCommand[] = [];
  const withoutFallback = text.replaceAll(FALLBACK, "");
  for (const match of withoutFallback.matchAll(/(?<!`)`([^`]+)`(?!`)/gu)) {
    const raw = match[1] ?? "";
    const content = raw.replace(/\s+/gu, " ").trim();
    if (content.startsWith("opum-tasks ")) {
      found.push(fromOpumSpan(content));
      continue;
    }
    found.push(...bareCommands(content));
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
      found.push(fromOpumSpan(line.replace(/\s+/gu, " ")));
    }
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
    const withoutFallback = text.replaceAll(FALLBACK, "");
    // Whitespace is collapsed so a command split over two lines still reads.
    const flat = withoutFallback.replace(/\s+/gu, " ");
    for (const match of flat.matchAll(OLD_COMMAND))
      oldCommands.push(`${source}: ${match[0]}`);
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

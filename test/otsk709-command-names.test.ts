import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
const ALL_COMMAND_PATHS = new Set(
  manifestCommandsFor(true)
    .map((entry) => commandPathOf(entry.name))
    .filter((path) => path.length > 0),
);
const ALL_COMMAND_ROOTS = new Set(
  [...ALL_COMMAND_PATHS].map((path) => path.split(" ")[0] ?? ""),
);

function cli(...args: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...args], { cwd: ROOT });
}

interface NamedCommand {
  readonly span: string;
  readonly command: string;
}

/** Leading lowercase words of a command remainder, stopping at an argument or option. */
function leadingWords(rest: string): readonly string[] {
  const words: string[] = [];
  for (const token of rest.trim().split(/\s+/u)) {
    if (!/^[a-z][a-z0-9-]*$/u.test(token)) break;
    words.push(token);
  }
  return words;
}

/** The longest manifest path among the leading words, or null when none matches. */
function knownPath(
  words: readonly string[],
  paths: ReadonlySet<string>,
): string | null {
  for (let take = words.length; take > 0; take -= 1) {
    const candidate = words.slice(0, take).join(" ");
    if (paths.has(candidate)) return candidate;
  }
  return null;
}

/** The whole command path named after `opum-tasks `, arguments excluded. */
function commandFromOpumSpan(content: string): string {
  const rest = content.slice("opum-tasks ".length);
  const words = leadingWords(rest);
  if (words.length === 0) {
    return rest.trim().split(/\s+/u)[0] ?? "";
  }
  return knownPath(words, COMMAND_PATHS) ?? words.join(" ");
}

/**
 * Command paths a bare command-table span names, including the slash shorthand
 * (`draft create/list/view`). Only spans that resolve to a path in the full
 * (alias) manifest count as command mentions, so a legacy-only row such as
 * `browser` is still collected and later rejected against the non-legacy set.
 */
function bareCommandPaths(content: string): readonly string[] {
  const tokens = content.replace(/\s+/gu, " ").trim().split(" ");
  const first = tokens[0] ?? "";
  if (!ALL_COMMAND_ROOTS.has(first)) return [];
  const found: string[] = [];
  const build = (index: number, words: readonly string[]): void => {
    if (index >= tokens.length) {
      const path = knownPath(words, ALL_COMMAND_PATHS);
      if (path !== null) found.push(path);
      return;
    }
    const token = tokens[index] ?? "";
    if (/^[a-z][a-z0-9-]*$/u.test(token)) {
      build(index + 1, [...words, token]);
      return;
    }
    const parts = token.split("/");
    if (
      parts.length > 1 &&
      parts.every((part) => /^[a-z][a-z0-9-]*$/u.test(part))
    ) {
      for (const part of parts) build(index + 1, [...words, part]);
      return;
    }
    const path = knownPath(words, ALL_COMMAND_PATHS);
    if (path !== null) found.push(path);
  };
  build(0, []);
  return [...new Set(found)];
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
      found.push({ span: content, command: commandFromOpumSpan(content) });
      continue;
    }
    for (const command of bareCommandPaths(content)) {
      found.push({ span: content, command });
    }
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
      const content = line.replace(/\s+/gu, " ");
      found.push({ span: content, command: commandFromOpumSpan(content) });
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
    for (const { span, command } of namedCommandsIn(text)) {
      if (command.startsWith("-")) continue;
      foundCommands += 1;
      if (!COMMAND_PATHS.has(command))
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
    for (const { span, command } of namedCommandsIn(text)) {
      if (command.startsWith("-")) continue;
      found += 1;
      if (!COMMAND_PATHS.has(command))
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

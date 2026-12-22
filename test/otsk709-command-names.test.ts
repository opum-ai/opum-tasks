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
const COMMAND_NAMES = new Set(
  manifestCommandsFor(false).map((entry) => entry.name.split(" ")[0]),
);
const ALL_COMMAND_NAMES = new Set(
  manifestCommandsFor(true).map((entry) => entry.name.split(" ")[0]),
);

function cli(...args: readonly string[]) {
  return runCommand([process.execPath, MAIN, ...args], { cwd: ROOT });
}

interface NamedCommand {
  readonly span: string;
  readonly command: string;
}

/**
 * Every command named in `text`: an `opum-tasks <command>` span or line, and a
 * bare command-table span such as the overview guide's browser row.
 * Bare spans are recognised by the command root the full (alias) manifest
 * declares, so a legacy-only row is still collected and then rejected against
 * the non-legacy manifest.
 */
function namedCommandsIn(text: string): readonly NamedCommand[] {
  const found: NamedCommand[] = [];
  for (const line of text.split("\n")) {
    const withoutFallback = line.replaceAll(FALLBACK, "");
    for (const span of withoutFallback.matchAll(/`([^`]+)`/g)) {
      const content = span[1] ?? "";
      if (content.startsWith("opum-tasks ")) {
        found.push({
          span: content,
          command: content.split(/\s+/)[1] ?? "",
        });
        continue;
      }
      const token = content.trim().split(/\s+/)[0] ?? "";
      if (ALL_COMMAND_NAMES.has(token))
        found.push({ span: content, command: token });
    }
    const trimmed = withoutFallback.trim();
    if (
      trimmed.startsWith("opum-tasks ") ||
      trimmed.startsWith("$ opum-tasks ")
    ) {
      const span = trimmed.replace(/^\$ /, "");
      found.push({ span, command: span.split(/\s+/)[1] ?? "" });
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
    for (const line of text.split("\n")) {
      const withoutFallback = line.replaceAll(FALLBACK, "");
      for (const match of withoutFallback.matchAll(OLD_COMMAND))
        oldCommands.push(`${source}: ${line}`);
    }
    for (const { span, command } of namedCommandsIn(text)) {
      if (command.startsWith("-")) continue;
      foundCommands += 1;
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
    for (const { span, command } of namedCommandsIn(text)) {
      if (command.startsWith("-")) continue;
      found += 1;
      if (!COMMAND_NAMES.has(command))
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

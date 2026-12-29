import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The program does not load configuration from the current folder. Every
// compile call names both options; the control in
// scripts/qualification/current-folder-configuration.mjs is the named
// exception.

const repoRoot = join(import.meta.dir, "..");
const CONTROL_FILE = "scripts/qualification/current-folder-configuration.mjs";
const DISABLE_OPTIONS = [
  "--no-compile-autoload-bunfig",
  "--no-compile-autoload-dotenv",
] as const;
const ENABLE_OPTIONS = [
  "--compile-autoload-bunfig",
  "--compile-autoload-dotenv",
] as const;
const SCOPES = ["scripts", ".github", "package.json"] as const;

interface Token {
  kind: "string" | "template" | "punct";
  value: string;
  start: number;
  end: number;
}

function skipString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source[index] === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

function skipTemplate(source: string, start: number): number {
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source[index] === "`") return index + 1;
    if (source[index] === "$" && source[index + 1] === "{") {
      index = skipBraces(source, index + 2);
      continue;
    }
    index += 1;
  }
  return source.length;
}

function skipBraces(source: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < source.length) {
    const character = source[index];
    if (character === '"' || character === "'") {
      index = skipString(source, index);
      continue;
    }
    if (character === "`") {
      index = skipTemplate(source, index);
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index);
      if (index === -1) return source.length;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      index = source.indexOf("*/", index + 2);
      if (index === -1) return source.length;
      index += 2;
      continue;
    }
    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  return source.length;
}

function skipRegex(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const character = source[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "\n") return index;
    if (character === "[") inClass = true;
    else if (character === "]") inClass = false;
    else if (character === "/" && !inClass) return index + 1;
    index += 1;
  }
  return source.length;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let last = "";
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index + 2);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (
      character === "/" &&
      (last === "" || "([{,;:=!&|?+-*%~^<>".includes(last))
    ) {
      index = skipRegex(source, index);
      last = "/";
      continue;
    }
    if (character === '"' || character === "'") {
      const end = skipString(source, index);
      tokens.push({
        kind: "string",
        value: source.slice(index + 1, Math.max(index + 1, end - 1)),
        start: index,
        end,
      });
      last = character;
      index = end;
      continue;
    }
    if (character === "`") {
      const end = skipTemplate(source, index);
      tokens.push({
        kind: "template",
        value: source.slice(index, end),
        start: index,
        end,
      });
      last = "`";
      index = end;
      continue;
    }
    if (character === "[" || character === "]") {
      tokens.push({
        kind: "punct",
        value: character,
        start: index,
        end: index + 1,
      });
    }
    if (!/\s/u.test(character)) last = character;
    index += 1;
  }
  return tokens;
}

function enclosingArray(source: string, position: number): string | null {
  const tokens = tokenize(source);
  const stack: number[] = [];
  let best: { start: number; end: number } | null = null;
  for (const token of tokens) {
    if (token.kind !== "punct") continue;
    if (token.value === "[") {
      stack.push(token.start);
      continue;
    }
    const start = stack.pop();
    if (start === undefined) continue;
    if (start < position && position < token.start) {
      if (best === null || token.start - start < best.end - best.start) {
        best = { start, end: token.start + 1 };
      }
    }
  }
  return best === null ? null : source.slice(best.start, best.end);
}

function countOption(
  text: string,
  option: string,
  style: Finding["style"],
): number {
  const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern =
    style === "quoted"
      ? new RegExp(`(["'])${escaped}\\1`, "g")
      : new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "g");
  return [...text.matchAll(pattern)].length;
}

function trackedFiles(): string[] {
  const result = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...SCOPES,
    ],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `git ls-files failed: ${new TextDecoder().decode(result.stderr)}`,
    );
  }
  return new TextDecoder().decode(result.stdout).split("\n").filter(Boolean);
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(stringValues);
  }
  return [];
}

interface Finding {
  file: string;
  region: string;
  style: "quoted" | "words";
}

function findingsFor(file: string, source: string): Finding[] {
  if (file.endsWith(".yml")) {
    const activeLines: string[] = [];
    let current = "";
    for (const raw of source.split("\n")) {
      if (raw.trimStart().startsWith("#")) continue;
      const line = current.length > 0 ? `${current} ${raw.trim()}` : raw;
      if (line.trimEnd().endsWith("\\")) {
        current = line.trimEnd().slice(0, -1);
        continue;
      }
      activeLines.push(line);
      current = "";
    }
    if (current.length > 0) activeLines.push(current);
    const regions: string[] = [];
    for (const line of activeLines) {
      const tokens = line.split(/\s+/u);
      if (!tokens.includes("--compile")) continue;
      regions.push(line);
    }
    return regions.map((region) => ({ file, region, style: "words" }));
  }
  if (file.endsWith(".json")) {
    const parsed = JSON.parse(source) as unknown;
    return stringValues(parsed)
      .filter((value) => /(?:^|\s)--compile(?:\s|$)/u.test(value))
      .map((region) => ({ file, region, style: "words" }));
  }
  if (file.endsWith(".mjs") || file.endsWith(".ts")) {
    const findings: Finding[] = [];
    for (const match of source.matchAll(/(["'])--compile\1/g)) {
      const index = match.index ?? 0;
      const region = enclosingArray(source, index);
      if (region !== null) findings.push({ file, region, style: "quoted" });
    }
    return findings;
  }
  return [];
}

test("the program does not load configuration from the current folder", async () => {
  const files = trackedFiles().filter(
    (file) =>
      file === "package.json" ||
      file.endsWith(".mjs") ||
      file.endsWith(".ts") ||
      file.endsWith(".json") ||
      file.endsWith(".yml"),
  );
  const findings: Finding[] = [];
  for (const file of files) {
    const source = readFileSync(join(repoRoot, file), "utf8");
    findings.push(...findingsFor(file, source));
  }
  expect(findings.length).toBeGreaterThanOrEqual(4);
  expect(findings.map((finding) => finding.file)).toContain(CONTROL_FILE);
  for (const finding of findings) {
    const control = finding.file === CONTROL_FILE;
    const counts = (options: readonly string[]) =>
      options.map((option) =>
        countOption(finding.region, option, finding.style),
      );
    expect({
      file: finding.file,
      disable: counts(DISABLE_OPTIONS),
      enable: counts(ENABLE_OPTIONS),
    }).toEqual(
      control
        ? {
            file: finding.file,
            disable: [0, 0],
            enable: [1, 1],
          }
        : {
            file: finding.file,
            disable: [1, 1],
            enable: [0, 0],
          },
    );
  }
});

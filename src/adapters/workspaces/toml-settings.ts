/**
 * OTSK-739: changes single settings of a `workspace.toml` on its own lines, so
 * comments, order, spacing, unknown tables and keys, and line ends stay. The
 * scanner only finds where keys and table headers are. That the result is
 * right is decided by the TOML parser, not by the scanner.
 */
import {
  WorkspaceError,
  type WorkspaceSettings,
} from "../../ports/workspaces.ts";

interface Entry {
  readonly table: readonly string[];
  readonly inArray: boolean;
  readonly key: readonly string[];
  readonly valueStart: number;
  readonly valueEnd: number;
}
interface Header {
  readonly path: readonly string[];
  readonly isArray: boolean;
  readonly lineStart: number;
}
interface Setting {
  readonly path: readonly string[];
  readonly value: string | readonly string[];
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((part, index) => part === b[index]);

/** The index after the string that starts at `start`. */
function skipString(text: string, start: number): number {
  const quote = text[start];
  const long = text.startsWith(quote.repeat(3), start);
  const close = long ? quote.repeat(3) : quote;
  let at = start + close.length;
  while (at < text.length) {
    if (quote === '"' && text[at] === "\\") at += 2;
    else if (text.startsWith(close, at)) {
      at += close.length;
      // A multi-line string may end in one or two quotes of its own.
      while (long && text[at] === quote) at += 1;
      return at;
    } else at += 1;
  }
  throw new Error("unterminated string");
}

/** The index of the next line end or the end of the text. */
function lineEndAt(text: string, from: number): number {
  const newline = text.indexOf("\n", from);
  const end = newline < 0 ? text.length : newline;
  return text[end - 1] === "\r" ? end - 1 : end;
}

/**
 * The text with each multi-line string cut down to `""`, so that no line inside
 * one is taken for a setting. For files that do not parse: an unclosed one
 * takes the rest of the file with it.
 */
export function withoutMultilineTexts(text: string): string {
  let result = "";
  let from = 0;
  let at = 0;
  while (at < text.length) {
    const next = text[at];
    if (next === "#") at = lineEndAt(text, at);
    else if (next !== '"' && next !== "'") at += 1;
    else if (text.startsWith(next.repeat(3), at)) {
      result += `${text.slice(from, at)}""`;
      try {
        at = skipString(text, at);
      } catch {
        return result;
      }
      from = at;
    } else {
      // An ordinary string ends at its quote or with its line.
      at += 1;
      while (at < text.length && text[at] !== next && text[at] !== "\n")
        at +=
          next === '"' && text[at] === "\\" && text[at + 1] !== "\n" ? 2 : 1;
      if (text[at] === next) at += 1;
    }
  }
  return result + text.slice(from);
}

/** Skips blanks, line ends and comments. */
function skipTrivia(text: string, start: number): number {
  let at = start;
  while (at < text.length) {
    if (" \t\r\n\uFEFF".includes(text[at])) at += 1;
    else if (text[at] === "#") at = lineEndAt(text, at);
    else break;
  }
  return at;
}

function skipBlanks(text: string, start: number): number {
  let at = start;
  while (text[at] === " " || text[at] === "\t") at += 1;
  return at;
}

function readKey(
  text: string,
  start: number,
): { readonly key: string[]; readonly end: number } {
  const key: string[] = [];
  let at = start;
  for (;;) {
    at = skipBlanks(text, at);
    if (text[at] === '"' || text[at] === "'") {
      const end = skipString(text, at);
      const parsed = Bun.TOML.parse(`${text.slice(at, end)} = 0`);
      key.push(Object.keys(parsed as object)[0] ?? "");
      at = end;
    } else {
      const bare = /[A-Za-z0-9_-]+/uy;
      bare.lastIndex = at;
      const match = bare.exec(text);
      if (!match) throw new Error("unreadable key");
      key.push(match[0]);
      at = bare.lastIndex;
    }
    at = skipBlanks(text, at);
    if (text[at] !== ".") return { key, end: at };
    at += 1;
  }
}

/** The index after the value that starts at `start`. */
function skipValue(text: string, start: number): number {
  const first = text[start];
  if (first === '"' || first === "'") return skipString(text, start);
  if (first === "[" || first === "{") {
    let depth = 0;
    let at = start;
    while (at < text.length) {
      const next = text[at];
      if (next === '"' || next === "'") at = skipString(text, at);
      else if (next === "#") at = lineEndAt(text, at);
      else {
        if (next === "[" || next === "{") depth += 1;
        if (next === "]" || next === "}") depth -= 1;
        at += 1;
        if (depth === 0) return at;
      }
    }
    throw new Error("unterminated value");
  }
  let end = start;
  while (end < text.length && !"#\r\n".includes(text[end])) end += 1;
  return start + text.slice(start, end).trimEnd().length;
}

function scan(text: string): {
  readonly entries: readonly Entry[];
  readonly headers: readonly Header[];
} {
  const entries: Entry[] = [];
  const headers: Header[] = [];
  let table: readonly string[] = [];
  let inArray = false;
  let at = skipTrivia(text, 0);
  while (at < text.length) {
    if (text[at] === "[") {
      const lineStart = text.lastIndexOf("\n", at) + 1;
      inArray = text[at + 1] === "[";
      const { key, end } = readKey(text, at + (inArray ? 2 : 1));
      table = key;
      headers.push({ path: key, isArray: inArray, lineStart });
      at = end + (inArray ? 2 : 1);
    } else {
      const { key, end } = readKey(text, at);
      if (text[end] !== "=") throw new Error("expected a value");
      const valueStart = skipBlanks(text, end + 1);
      const valueEnd = skipValue(text, valueStart);
      entries.push({ table, inArray, key, valueStart, valueEnd });
      at = valueEnd;
    }
    at = skipTrivia(text, at);
  }
  return { entries, headers };
}

function literal(value: string | readonly string[]): string {
  return typeof value === "string"
    ? JSON.stringify(value)
    : `[${value.map((entry) => JSON.stringify(entry)).join(", ")}]`;
}

function bareName(path: readonly string[]): string {
  return path.join(".");
}

/** `text` with one setting set. */
function apply(text: string, setting: Setting): string {
  const { entries, headers } = scan(text);
  const found = entries.find(
    (entry) =>
      !entry.inArray && same([...entry.table, ...entry.key], setting.path),
  );
  if (found)
    return (
      text.slice(0, found.valueStart) +
      literal(setting.value) +
      text.slice(found.valueEnd)
    );

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const table = setting.path.slice(0, -1);
  const line = (path: readonly string[]) =>
    `${bareName(path)} = ${literal(setting.value)}`;
  const insertAfter = (from: number, added: string) => {
    const at = lineEndAt(text, from);
    return text.slice(0, at) + eol + added + text.slice(at);
  };
  const append = (added: string, blankLine: boolean) => {
    if (text === "") return added + eol;
    const ended = text.endsWith("\n");
    const gap = blankLine && !/\n[ \t\r]*\n$/u.test(text) ? eol : "";
    return ended ? text + gap + added + eol : text + eol + gap + added;
  };

  if (table.length === 0) {
    // Nothing goes in front of a byte-order mark.
    const start = text.startsWith("\uFEFF") ? 1 : 0;
    const last = entries.findLast((entry) => entry.table.length === 0);
    if (last) return insertAfter(last.valueEnd, line(setting.path));
    const header = headers[0];
    if (!header) return append(line(setting.path), false);
    // Above the header, and above the comment that belongs to it.
    let at = header.lineStart;
    while (at > 0) {
      const previous = text.lastIndexOf("\n", at - 2) + 1;
      if (!text.slice(previous, at).trimStart().startsWith("#")) break;
      at = previous;
    }
    at = Math.max(at, start);
    return text.slice(0, at) + line(setting.path) + eol + text.slice(at);
  }

  const leaf = setting.path.slice(-1);
  const header = headers.find(
    (candidate) => !candidate.isArray && same(candidate.path, table),
  );
  if (header) {
    const last = entries.findLast(
      (entry) => !entry.inArray && same(entry.table, table),
    );
    return insertAfter(last?.valueEnd ?? header.lineStart, line(leaf));
  }
  // A table made of dotted keys takes another one; a header would redefine it.
  const dotted = entries.findLast(
    (entry) =>
      entry.table.length === 0 &&
      entry.key.length > 1 &&
      entry.key[0] === table[0],
  );
  if (dotted) return insertAfter(dotted.valueEnd, line(setting.path));
  return append(`[${bareName(table)}]${eol}${line(leaf)}`, true);
}

/** A TOML document; a byte-order mark at its start is not part of it. */
export function parseToml(text: string): Record<string, unknown> {
  return Bun.TOML.parse(text.replace(/^\uFEFF/u, "")) as Record<
    string,
    unknown
  >;
}

function read(document: unknown, path: readonly string[]): unknown {
  let value = document;
  for (const key of path)
    value = (value as Record<string, unknown> | undefined)?.[key];
  return value;
}

function write(document: Record<string, unknown>, setting: Setting): void {
  let target = document;
  for (const key of setting.path.slice(0, -1)) {
    target[key] ??= {};
    target = target[key] as Record<string, unknown>;
  }
  target[setting.path[setting.path.length - 1] as string] = setting.value;
}

function settingsList(settings: WorkspaceSettings): readonly Setting[] {
  const all: readonly (readonly [
    readonly string[],
    Setting["value"] | undefined,
  ])[] = [
    [["name"], settings.name],
    [["taskIdPrefix"], settings.taskIdPrefix],
    [["agents", "skill_source"], settings.agentSkillSource],
    [["tasks", "types"], settings.taskVocabulary?.types],
    [["tasks", "priorities"], settings.taskVocabulary?.priorities],
  ];
  return all.flatMap(([path, value]) =>
    value === undefined ? [] : [{ path, value }],
  );
}

/**
 * The new content of an existing file, or undefined when it already says what
 * is asked. Throws `invalid_configuration` when the file does not parse, or
 * when the parsed result would differ in anything but the settings.
 */
export function editWorkspaceSettings(
  bytes: Uint8Array,
  settings: WorkspaceSettings,
  file: string,
): string | undefined {
  const asked = settingsList(settings);
  if (asked.length === 0) return undefined;
  const refuse = (why: string) =>
    new WorkspaceError(
      "invalid_configuration",
      `${file}: ${why} Nothing was written. Change the file by hand, then retry.`,
    );
  let text: string;
  let expected: Record<string, unknown>;
  try {
    // Bytes that are not UTF-8 would not survive being written back.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
    expected = parseToml(text);
  } catch {
    throw refuse("the file is not valid TOML.");
  }
  const changes = asked.filter(
    (setting) =>
      !Bun.deepEquals(read(expected, setting.path), setting.value, true),
  );
  if (changes.length === 0) return undefined;
  let result = text;
  let unchanged = false;
  try {
    for (const setting of changes) {
      result = apply(result, setting);
      write(expected, setting);
    }
    unchanged = Bun.deepEquals(parseToml(result), expected, true);
  } catch {
    unchanged = false;
  }
  if (!unchanged)
    throw refuse(
      `${changes.map((setting) => bareName(setting.path)).join(", ")} cannot be changed without changing something else.`,
    );
  return result;
}

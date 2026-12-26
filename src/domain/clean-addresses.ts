import { z } from "zod";

import { defineField } from "./unknown-fields.ts";

/**
 * Cleans addresses before text is shown or stored: the name and password before
 * an address's host, a query or fragment that carries values, and the value of
 * a sign-in header. All other text is kept as it is.
 *
 * Every scan is linear: a diagnostic can be long, so no pattern here nests one
 * repetition inside another.
 */
export function cleanAddresses(text: string): string {
  return cleanBare(cleanSchemed(text.replace(HEADER, "$1<removed>")));
}

/**
 * OTSK-738: the display half of keeping unknown fields. A record is shown
 * through its schema so that every field this version KNOWS renders exactly
 * as it always did, while anything this version has no name for is treated as
 * opaque authored content: the unknown field's name, and every string beneath
 * it, pass through {@link cleanAddresses}. Known fields are never cleaned
 * here -- a known text field is shown as today.
 *
 * The schema is the same object the record was checked with, so the walk can
 * never drift from the check: an unknown key is exactly a key the schema has
 * no entry for. The disk and every revision keep the original value; this
 * runs only on the copy a command is about to print, and it runs before
 * `--fields` picks columns.
 *
 * The walk is driven by zod's PUBLIC class exports (`instanceof`), because
 * the record schemas are plain `z.looseObject`/`z.array`/`z.union`
 * compositions and zod 4.4.3 exposes no type-name accessor -- the internal
 * `_zod.def` layout is version-private and is not read here.
 */
export function cleanUnknownFields<T>(value: T, schema: z.ZodType): T {
  return walk(value, schema) as T;
}

/** Through the wrappers this repository's schemas actually use. */
function innerSchema(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
    // `unwrap` returns zod's unbranded base type; every real schema instance
    // satisfies the branded `ZodType` surface this walker uses.
    current = current.unwrap() as z.ZodType;
  }
  return current;
}

function walk(value: unknown, schema: z.ZodType): unknown {
  if (value === null || typeof value !== "object") return value;
  const inner = innerSchema(schema);
  if (Array.isArray(value)) {
    if (!(inner instanceof z.ZodArray)) return value;
    return value.map((entry) => walk(entry, inner.element as z.ZodType));
  }
  if (inner instanceof z.ZodUnion) {
    const branch = (inner.options as readonly z.ZodType[]).find(
      (option) => option.safeParse(value).success,
    );
    if (branch === undefined) return value;
    return walk(value, branch);
  }
  if (!(inner instanceof z.ZodObject)) return value;
  const shape = inner.shape;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const child = Object.hasOwn(shape, key) ? shape[key] : undefined;
    if (child === undefined) {
      // Unknown field: its name, and every string beneath it, are cleaned.
      defineCleaned(result, key, cleanStrings(entry));
    } else {
      defineField(result, key, walk(entry, child));
    }
  }
  return result;
}

/** Two names can be equal once cleaned; the later one gets a number. */
function defineCleaned(target: object, key: string, value: unknown): void {
  const cleaned = cleanAddresses(key);
  let name = cleaned;
  for (let number = 2; Object.hasOwn(target, name); number += 1)
    name = `${cleaned} (${number})`;
  defineField(target, name, value);
}

/** Every string in an opaque subtree, keys included (OTSK-738). */
function cleanStrings(value: unknown): unknown {
  if (typeof value === "string") return cleanAddresses(value);
  if (Array.isArray(value)) return value.map(cleanStrings);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>))
      defineCleaned(result, key, cleanStrings(entry));
    return result;
  }
  return value;
}

const HEADER =
  /((?:proxy-authorization|authorization|private-token|job-token)[ \t]*:[ \t]*)[^\s'"][^\r\n'"]*/giu;
const SCHEME_CHARACTER = /[A-Za-z0-9+.-]/u;
const UNQUOTED = /[^\s'"<>]*/uy;
const SINGLE_QUOTED = /[^'\r\n]*/uy;
const DOUBLE_QUOTED = /[^"\r\n]*/uy;

/** Where the run of `pattern` that starts at `from` ends. */
function runEnd(pattern: RegExp, text: string, from: number): number {
  pattern.lastIndex = from;
  pattern.exec(text);
  return pattern.lastIndex;
}

interface Address {
  /** Where the scheme starts. */
  readonly start: number;
  /** Where the text after `://` starts. */
  readonly body: number;
}

/** The next `scheme://` whose scheme starts at or after `from`. */
function nextAddress(text: string, from: number): Address | null {
  let separator = text.indexOf("://", from);
  while (separator !== -1) {
    let start = separator;
    while (start > from && SCHEME_CHARACTER.test(text[start - 1] as string))
      start -= 1;
    if (start < separator) return { start, body: separator + 3 };
    separator = text.indexOf("://", separator + 3);
  }
  return null;
}

/** Inside quotes an address runs to the closing quote, spaces included. */
function addressEnd(text: string, { start, body }: Address): number {
  const quote = text[start - 1];
  if (quote === "'" || quote === '"') {
    const close = runEnd(
      quote === "'" ? SINGLE_QUOTED : DOUBLE_QUOTED,
      text,
      body,
    );
    if (text[close] === quote) return close;
  }
  return runEnd(UNQUOTED, text, body);
}

/** Addresses with `scheme://`. Each one in a word is read on its own. */
function cleanSchemed(text: string): string {
  let out = "";
  let done = 0;
  let address = nextAddress(text, 0);
  while (address !== null) {
    const first = address;
    const end = addressEnd(text, first);
    const inside = [first];
    address = nextAddress(text, first.body);
    while (address !== null && address.start < end) {
      inside.push(address);
      address = nextAddress(text, address.body);
    }
    // Values may run on into a further address, so nothing is kept.
    if (inside.length > 1 && hasValues(text.slice(first.body, end))) {
      out += `${text.slice(done, first.body)}<removed>`;
      done = end;
      continue;
    }
    for (const [index, { start, body }] of inside.entries()) {
      if (text.slice(start, body).toLowerCase() === "file://") continue;
      const following = inside[index + 1];
      const segment = text.slice(body, following?.start ?? end);
      // The next `://` stands in this one's name or password: the word before
      // it goes too.
      if (
        following !== undefined &&
        (segment.endsWith(":") ||
          !isHostAndPort(segment.split("/", 1)[0] as string))
      ) {
        out += `${text.slice(done, body)}<removed>`;
        done = following.body - 3;
        continue;
      }
      out += text.slice(done, body) + cleanAfterScheme(segment);
      done = following?.start ?? end;
    }
  }
  return out + text.slice(done);
}

/** A host (with a dot, `localhost` or an IP) and an optional numeric port. */
function isHostAndPort(head: string): boolean {
  if (head.includes("@")) return false;
  const value = head.split(/[?#]/u, 1)[0] as string;
  let end = value.length;
  while (end > 0 && ".,;:)}`".includes(value[end - 1] as string)) end -= 1;
  const host = /^(\[[0-9A-Fa-f:.]+\]|[\p{L}\p{M}\p{N}.-]+)(?::[0-9]*)?$/u.exec(
    value.slice(0, end),
  )?.[1];
  return (
    host !== undefined &&
    (host.startsWith("[") ||
      host.includes(".") ||
      host.toLowerCase() === "localhost")
  );
}

/** Everything after `scheme://`. */
function cleanAfterScheme(body: string): string {
  const slash = body.indexOf("/");
  const head = slash === -1 ? body : body.slice(0, slash);
  let rest = body;
  if (head !== "" && !isHostAndPort(head)) {
    const at = body.lastIndexOf("@");
    if (at === -1) rest = `<removed>${body.slice(head.length)}`;
    else if (body.slice(0, at) !== "git") {
      // An `@` inside a query value: nothing after it can be trusted.
      if (hasValues(body.slice(0, at))) return "<removed>";
      rest = body.slice(at + 1);
    }
  }
  return hasValues(rest)
    ? `${rest.slice(0, rest.search(/[?#]/u) + 1)}<removed>`
    : rest;
}

/** Whether a query or fragment with a `=` starts somewhere in `text`. */
function hasValues(text: string): boolean {
  const mark = text.search(/[?#]/u);
  return mark !== -1 && text.includes("=", mark);
}

const LEADING_PUNCTUATION = /^[([{,=]*/u;
const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|\/(?!\/)|\.\.?[\\/]|~)/u;
const HOST_AND_SEPARATOR =
  /(\[[0-9A-Fa-f:.]+\]|[\p{L}\p{M}\p{N}._-]+)([:/]?)/uy;

/** What reads as a host with nothing after it: a domain or a full IP. */
const WHOLE_HOST = /^\[|^\d+\.\d+\.\d+\.\d+\.?$|\.\p{L}{2,}\.?$/u;
/** Digits and dots that are no IP: a version, as in the folder `app@2.0`. */
const VERSION = /^(?!\d+\.\d+\.\d+\.\d+\.?$)\d*\.[\d.]*$/u;

/** `name@host`, `name@host:path` and `name@host/path`, without a scheme. */
function cleanBare(text: string): string {
  return text.replace(/[^\s'"<>]+/gu, (word) => {
    if (!word.includes("@")) return word;
    if (!word.includes("://")) return cleanBareWord(word);
    // A word with a schemed address can hold a bare one beside it.
    return word
      .split(/([,;|?&#=]+)/u)
      .map((part) => (part.includes("://") ? part : cleanBareWord(part)))
      .join("");
  });
}

function cleanBareWord(word: string): string {
  const prefix = LEADING_PUNCTUATION.exec(word)?.[0] ?? "";
  const value = word.slice(prefix.length);
  if (LOCAL_PATH.test(value)) return word;
  // Where a name of the form `x:y` starts.
  const pair = value.search(/.:./u);
  const slash = value.indexOf("/");
  for (
    let at = value.lastIndexOf("@");
    at > -1;
    at = at === 0 ? -1 : value.lastIndexOf("@", at - 1)
  ) {
    HOST_AND_SEPARATOR.lastIndex = at + 1;
    const match = HOST_AND_SEPARATOR.exec(value);
    if (match === null) continue;
    const name = value.slice(0, at);
    // `@scope/name`, also after `npm:` or a folder.
    if (name === "" || name.endsWith("/") || name.endsWith(":")) continue;
    const [, host = "", separator] = match;
    const named = pair !== -1 && pair + 3 <= at;
    const folder = slash !== -1 && slash < at;
    // A local path, as in `packages/ui@2.0/`.
    if (!named && (folder || VERSION.test(host))) continue;
    if (separator === "") {
      if (!named || folder || !WHOLE_HOST.test(host)) continue;
    } else if (separator === ":") {
      if (HOST_AND_SEPARATOR.lastIndex === value.length && !named) continue;
    } else if (!/[.[]/u.test(host) && !named) continue;
    return name === "git" ? word : prefix + value.slice(at + 1);
  }
  return word;
}

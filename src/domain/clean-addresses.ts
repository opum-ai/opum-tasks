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

function schemeStart(text: string, separator: number, floor: number): number {
  let start = separator;
  while (start > floor && SCHEME_CHARACTER.test(text[start - 1] as string))
    start -= 1;
  return start;
}

/** Addresses with `scheme://`. */
function cleanSchemed(text: string): string {
  let out = "";
  let done = 0;
  // The end of the unquoted word being read, shared by the addresses in it.
  let word = -1;
  let separator = text.indexOf("://");
  while (separator !== -1) {
    const start = schemeStart(text, separator, done);
    const body = separator + 3;
    let next = text.indexOf("://", body);
    if (start === separator) {
      separator = next;
      continue;
    }
    // Inside quotes an address runs to the closing quote, spaces included.
    const quote = text[start - 1];
    let end = -1;
    if (quote === "'" || quote === '"') {
      const close = runEnd(
        quote === "'" ? SINGLE_QUOTED : DOUBLE_QUOTED,
        text,
        body,
      );
      if (text[close] === quote && (next === -1 || next > close)) end = close;
    }
    if (end === -1) {
      if (word < body) word = runEnd(UNQUOTED, text, body);
      end = word;
    }
    // A second address joined to the path of the first is read on its own.
    if (next !== -1 && next < end) {
      const second = schemeStart(text, next, body);
      const before = text.slice(body, second);
      const slash = before.indexOf("/");
      if (
        slash !== -1 &&
        isHostAndPort(before.slice(0, slash)) &&
        !/[?#]/u.test(before)
      )
        end = second;
    }
    if (next !== -1 && next < end) next = text.indexOf("://", end);
    if (text.slice(start, separator).toLowerCase() !== "file") {
      out += text.slice(done, body) + cleanAfterScheme(text.slice(body, end));
      done = end;
    }
    separator = next;
  }
  return out + text.slice(done);
}

/** A host (with a dot, `localhost` or an IP) and an optional numeric port. */
function isHostAndPort(head: string): boolean {
  if (head.includes("@")) return false;
  const value = head.split(/[?#]/u, 1)[0] as string;
  let end = value.length;
  while (end > 0 && ".,;:)".includes(value[end - 1] as string)) end -= 1;
  const host = /^(\[[0-9A-Fa-f:.]+\]|[^\s/:[\]%'"\\]+)(?::[0-9]*)?$/u.exec(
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
const HOST_AND_SEPARATOR = /(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)([:/])/uy;

/** `name@host:path` and `name@host/path`, without a scheme. */
function cleanBare(text: string): string {
  return text.replace(/[^\s'"<>]+/gu, (word) => {
    if (!word.includes("@") || word.includes("://")) return word;
    const prefix = LEADING_PUNCTUATION.exec(word)?.[0] ?? "";
    const value = word.slice(prefix.length);
    if (LOCAL_PATH.test(value)) return word;
    // Where a name of the form `x:y` starts.
    const pair = value.search(/.:./u);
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
      if (separator === ":") {
        if (HOST_AND_SEPARATOR.lastIndex === value.length) continue;
      } else if (!/[.[]/u.test(host) && (pair === -1 || pair + 3 > at))
        continue;
      return name === "git" ? word : prefix + value.slice(at + 1);
    }
    return word;
  });
}

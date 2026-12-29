// OTSK-709: a command named in a shipped text is accepted only when every word
// and option of it is accounted for. Shared by the clean-install proof
// (test-command-names.mjs) and the source-tree test, so both read a command the
// same way. Everything here comes from the program's own contract: the manifest
// entry names and parameters, the usage lines of `help`, and the guide names.

const WORD = /^[a-z][a-z0-9-]*$/u;
// What a reader would type where a command word goes: `_` and `/` included.
const TYPED = /^[a-z][a-z0-9_/-]*$/u;
// One command ends here and another may follow.
const CHAIN = new Set(["&&", "||", ";", "|"]);
// Anything from here on belongs to the shell or a comment, not to the command.
const END = new Set([">", ">>", "<<", "#", "--"]);
const REDIRECT = /^\d?>/u;
const PROGRAMS = new Set(["opum-tasks", "quest"]);
// Every command takes these; no per-command flag list carries them.
const GLOBAL_FLAGS = ["--json", "--plain", "--help", "-h"];
const ELLIPSIS = /^(?:\.\.\.|…)\]*$/u;

/** The leading words of `tokens` that match `pattern`. */
function leading(tokens, pattern) {
  const words = [];
  for (const token of tokens) {
    if (!pattern.test(token)) break;
    words.push(token);
  }
  return words;
}

// `&&`, `||`, `;` and a pipe into the program may be written without spaces.
const split = (text) =>
  text
    .replace(/&&|\|\||;|\|(?=\s*(?:opum-tasks|quest)\s)/gu, " $& ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);

/**
 * `entries` are manifest commands ({ name, parameters }), `usages` the usage
 * lines `help` prints, `guides` the guide names.
 */
export function commandContract(entries, usages, guides) {
  const paths = new Set();
  const groups = new Set();
  const positional = new Map();
  const flags = new Map();
  for (const entry of entries) {
    const words = leading(split(entry.name), WORD);
    if (words.length === 0) continue;
    const path = words.join(" ");
    paths.add(path);
    for (let take = 1; take < words.length; take += 1) {
      groups.add(words.slice(0, take).join(" "));
    }
    positional.set(
      path,
      Math.max(
        positional.get(path) ?? 0,
        (entry.parameters?.positional ?? []).length,
      ),
    );
    const known = flags.get(path) ?? new Map();
    for (const [flag, shape] of Object.entries(entry.parameters?.flags ?? {})) {
      known.set(flag, shape.value);
    }
    flags.set(path, known);
  }
  // Bare words a usage line spells out after its path (`completion bash`).
  const literals = new Map();
  for (const usage of usages) {
    const tokens = split(usage).slice(1);
    const words = leading(tokens, WORD);
    for (let take = words.length; take > 0; take -= 1) {
      const path = words.slice(0, take).join(" ");
      if (!paths.has(path)) continue;
      const known = literals.get(path) ?? new Set();
      for (const word of words.slice(take)) known.add(word);
      literals.set(path, known);
      break;
    }
  }
  return {
    paths,
    groups,
    positional,
    flags,
    literals,
    guides: new Set(guides),
  };
}

/**
 * The index of the token that completes the quoted text or placeholder that
 * `tokens[index]` opens (at its start, or after `=`); -1 when it opens none or
 * never closes it.
 */
function extent(tokens, index) {
  const opening = /(?:^|=)(["'<[])/u.exec(tokens[index] ?? "");
  if (!opening) return -1;
  const open = opening[1];
  const close = { "<": ">", "[": "]", '"': '"', "'": "'" }[open];
  let depth = 1;
  let from = opening.index + opening[0].length;
  for (let at = index; at < tokens.length; at += 1) {
    for (const char of tokens[at].slice(from)) {
      if (char === close) depth -= 1;
      else if (char === open) depth += 1;
      if (depth === 0) return at;
    }
    from = 0;
  }
  return -1;
}

const count = (token, char) => token.split(char).length - 1;

/**
 * What follows a command's words: the options it does not have, and the words
 * that are no placeholder, quoted text or option value. `filled` counts every
 * argument place used, placeholders and quoted text included.
 */
function argumentsOf(tokens, flags) {
  const unknown = [];
  const bare = [];
  let filled = 0;
  // Depth of `[...]` around options, where `|` separates alternatives.
  let optional = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (END.has(token) || REDIRECT.test(token)) break;
    if (CHAIN.has(token)) {
      if (token === "|" && optional > 0) continue;
      break;
    }
    const start = index;
    const option = /^\[*(-[^=\]]*)/u.exec(token)?.[1];
    if (option !== undefined) {
      const shape = flags.get(option);
      const next = tokens[index + 1];
      if (shape === undefined) unknown.push(option);
      if (token.includes("=")) {
        index = Math.max(index, extent(tokens, index));
      } else if (
        // An unknown option takes its value with it: the option is the fault.
        shape !== "none" &&
        !token.endsWith("]") &&
        next !== undefined &&
        !/^\[?-/u.test(next) &&
        !CHAIN.has(next) &&
        !END.has(next)
      ) {
        index = Math.max(index + 1, extent(tokens, index + 1));
      }
    } else {
      const end = extent(tokens, index);
      if (end >= 0) {
        index = end;
        filled += 1;
      } else if (!ELLIPSIS.test(token)) {
        bare.push({ word: token, place: filled });
        filled += 1;
      }
    }
    for (const passed of tokens.slice(start, index + 1)) {
      optional = Math.max(
        0,
        optional + count(passed, "[") - count(passed, "]"),
      );
    }
  }
  return { unknown, bare, filled };
}

function refusalFor(path, rest, contract) {
  const flags = new Map([
    ...GLOBAL_FLAGS.map((flag) => [flag, "none"]),
    ...(contract.flags.get(path) ?? []),
  ]);
  const { unknown, bare, filled } = argumentsOf(rest, flags);
  if (unknown.length > 0) return `${path} has no option ${unknown.join(" ")}`;
  if (bare.length === 0) return null;
  const words = bare.map(({ word }) => word);
  if (path === "help") {
    const topic = words.join(" ");
    return contract.paths.has(topic) || contract.groups.has(topic)
      ? null
      : `help ${topic}: ${topic} is not a command`;
  }
  if (path === "instructions") {
    return filled === 1 && contract.guides.has(words[0])
      ? null
      : `instructions ${words.join(" ")}: not a guide`;
  }
  const places = contract.positional.get(path) ?? 0;
  const extra = bare
    .filter(
      ({ word, place }) =>
        place >= places && !contract.literals.get(path)?.has(word),
    )
    .map(({ word }) => word);
  return extra.length > 0
    ? `${path} takes no argument ${extra.join(" ")}`
    : null;
}

function readTokens(tokens, contract) {
  const words = leading(tokens, TYPED);
  if (words.length === 0) return null;
  let take = words.length;
  while (take > 0 && !contract.paths.has(words.slice(0, take).join(" "))) {
    take -= 1;
  }
  if (take === 0) {
    return {
      path: words.join(" "),
      words,
      refusal: `${words.join(" ")} is not a command`,
    };
  }
  const path = words.slice(0, take).join(" ");
  return {
    path,
    words: words.slice(0, take),
    refusal: refusalFor(path, tokens.slice(take), contract),
  };
}

/**
 * Reads the command named by `rest` (the text after the program's name).
 * Returns null when it starts with no command word; otherwise the longest known
 * path (or, when none is, the whole leading sequence) and `refusal`: why the
 * words and options do not all exist, or null.
 */
export function readCommand(rest, contract) {
  return readTokens(split(rest), contract);
}

/**
 * The command `rest` starts with and every further `opum-tasks` (or `quest`)
 * command after `&&`, `||`, `;` or `|`. `name` is the program a further command
 * names, and null for the first one.
 */
export function readCommands(rest, contract) {
  const tokens = split(rest);
  const found = [];
  const first = readTokens(tokens, contract);
  if (first) found.push({ name: null, ...first });
  for (let index = 0; index < tokens.length; index += 1) {
    const end = extent(tokens, index);
    if (end >= 0) {
      index = end;
      continue;
    }
    const name = tokens[index + 1];
    if (!CHAIN.has(tokens[index]) || !PROGRAMS.has(name)) continue;
    const read = readTokens(tokens.slice(index + 2), contract);
    if (read) found.push({ name, ...read });
  }
  return found;
}

// OTSK-709: a command named in a shipped text is accepted only when every word
// of it is accounted for. Shared by the clean-install proof
// (test-command-names.mjs) and the source-tree test, so both read a command the
// same way. Everything here comes from the program's own contract: the manifest
// entry names and parameters, the usage lines of `help`, and the guide names.

const WORD = /^[a-z][a-z0-9-]*$/u;
// Anything from here on belongs to the shell or a comment, not to the command.
const STOP = new Set(["|", "||", "&&", ";", ">", ">>", "<<", "#", "--"]);

/** The leading lowercase words of a manifest name or command remainder. */
function leading(tokens) {
  const words = [];
  for (const token of tokens) {
    if (!WORD.test(token)) break;
    words.push(token);
  }
  return words;
}

const split = (text) => text.trim().split(/\s+/u).filter(Boolean);

/**
 * `entries` are manifest commands ({ name, parameters }), `usages` the usage
 * lines `help` prints, `guides` the guide names.
 */
export function commandContract(entries, usages, guides) {
  const paths = new Set();
  const groups = new Set();
  const positional = new Set();
  const booleanFlags = new Set();
  for (const entry of entries) {
    const words = leading(split(entry.name));
    if (words.length === 0) continue;
    const path = words.join(" ");
    paths.add(path);
    for (let take = 1; take < words.length; take += 1) {
      groups.add(words.slice(0, take).join(" "));
    }
    if ((entry.parameters?.positional ?? []).length > 0) positional.add(path);
    for (const [flag, shape] of Object.entries(entry.parameters?.flags ?? {})) {
      if (shape.value === "none") booleanFlags.add(flag);
    }
  }
  // Bare words a usage line spells out after its path (`completion bash`).
  const literals = new Map();
  for (const usage of usages) {
    const tokens = split(usage).slice(1);
    const words = leading(tokens);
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
    booleanFlags,
    literals,
    guides: new Set(guides),
  };
}

/** The index of the token that closes what `tokens[index]` opens. */
function closing(tokens, index) {
  const open = tokens[index][0];
  const close = { "<": ">", "[": "]", '"': '"', "'": "'" }[open];
  if (!close) return index;
  for (let at = index; at < tokens.length; at += 1) {
    const token = at === index ? tokens[at].slice(1) : tokens[at];
    if (token.includes(close)) return at;
  }
  return tokens.length - 1;
}

/** Bare words that are no placeholder, option, option value or quoted text. */
function bareWords(tokens, booleanFlags) {
  const words = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (STOP.has(token)) break;
    if (token.startsWith("--")) {
      const next = tokens[index + 1];
      if (token.includes("=") || booleanFlags.has(token)) continue;
      if (next === undefined || next.startsWith("-") || STOP.has(next)) {
        continue;
      }
      // `--json` and `--plain` take no value and are no part of any command's
      // own flag list.
      if (token === "--json" || token === "--plain") continue;
      index = closing(tokens, index + 1);
      continue;
    }
    if (/^[<["']/u.test(token)) {
      index = closing(tokens, index);
      continue;
    }
    if (WORD.test(token)) words.push(token);
  }
  return words;
}

/**
 * Reads the command named by `rest` (the text after the program's name).
 * Returns null when it starts with no command word; otherwise the longest known
 * path (or, when none is, the whole leading sequence) and `refusal`: why the
 * words do not all exist, or null.
 */
export function readCommand(rest, contract) {
  const tokens = split(rest);
  const words = leading(tokens);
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
  const found = { path, words: words.slice(0, take), refusal: null };
  const after = bareWords(tokens.slice(take), contract.booleanFlags);
  if (after.length === 0) return found;
  if (path === "help") {
    const topic = after.join(" ");
    if (!contract.paths.has(topic) && !contract.groups.has(topic)) {
      found.refusal = `help ${topic}: ${topic} is not a command`;
    }
  } else if (path === "instructions") {
    if (after.length > 1 || !contract.guides.has(after[0])) {
      found.refusal = `instructions ${after.join(" ")}: not a guide`;
    }
  } else if (!contract.positional.has(path)) {
    const extra = after.filter(
      (word) => !contract.literals.get(path)?.has(word),
    );
    if (extra.length > 0) {
      found.refusal = `${path} takes no argument ${extra.join(" ")}`;
    }
  }
  return found;
}

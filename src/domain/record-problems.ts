import type { z } from "zod";

import {
  newerMarks,
  type RecordProblem,
  type RecordSink,
  shownRecordPath,
} from "./records.ts";

/**
 * OTSK-742: what is wrong with one stored record, in texts that are all fixed.
 * Nothing here repeats what the file holds: a field path is made of the
 * schema's own names and positions, and an allowed value comes from the schema.
 */

interface Fault {
  readonly field: string | null;
  readonly problem: string;
}

/** Where `text` stops being JSON, as a line and a column from 1. */
function jsonErrorPlace(text: string): { line: number; column: number } {
  let at = 0;
  const space = () => {
    while (/[ \t\r\n]/u.test(text[at] ?? "")) at += 1;
  };
  const take = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at = pattern.lastIndex;
    return match !== null;
  };
  const string = (): boolean => {
    if (text[at] !== '"') return false;
    at += 1;
    while (at < text.length) {
      const char = text[at] as string;
      if (char === '"') {
        at += 1;
        return true;
      }
      if (char < " ") return false;
      if (char === "\\") {
        if (!take(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/uy)) return false;
      } else at += 1;
    }
    return false;
  };
  const value = (depth: number): boolean => {
    space();
    const open = text[at];
    if (open !== "{" && open !== "[")
      return open === '"'
        ? string()
        : take(/true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy);
    if (depth > 500) return false;
    const close = open === "{" ? "}" : "]";
    at += 1;
    space();
    if (text[at] === close) {
      at += 1;
      return true;
    }
    for (;;) {
      if (open === "{") {
        space();
        if (!string()) return false;
        space();
        if (text[at] !== ":") return false;
        at += 1;
      }
      if (!value(depth + 1)) return false;
      space();
      if (text[at] === close) {
        at += 1;
        return true;
      }
      if (text[at] !== ",") return false;
      at += 1;
    }
  };
  if (value(0)) space();
  const before = text.slice(0, at).split("\n");
  return { line: before.length, column: (before.at(-1) as string).length + 1 };
}

function notJson(text: string): Fault {
  const { line, column } = jsonErrorPlace(text);
  return {
    field: null,
    problem: `not valid JSON (line ${line}, column ${column})`,
  };
}

const EXPECTED: Readonly<Record<string, string>> = {
  string: "expected text",
  number: "expected a number",
  int: "expected a whole number",
  boolean: "expected true or false",
  array: "expected a list",
  object: "expected a group of fields",
  record: "expected a group of fields",
};

function present(raw: unknown, path: readonly PropertyKey[]): boolean {
  let at = raw;
  for (const key of path) {
    if (at === null || typeof at !== "object" || !Object.hasOwn(at, key))
      return false;
    at = (at as Record<PropertyKey, unknown>)[key];
  }
  return true;
}

function issueText(issue: z.core.$ZodIssue, raw: unknown): string {
  if (!present(raw, issue.path)) return "is missing";
  switch (issue.code) {
    case "invalid_type":
      return EXPECTED[issue.expected] ?? "has the wrong type";
    case "invalid_value":
      return `expected one of ${issue.values.map(String).join(", ")}`;
    case "too_small":
      return issue.origin === "string" ? "is empty" : "is too small";
    case "invalid_format":
      return "is not in the expected form";
    case "invalid_union":
      return "has the wrong type";
    default:
      return "is not valid";
  }
}

/** A rule the schema does not hold, found by the message its check throws. */
const DUPLICATED: Readonly<Record<string, string>> = {
  Labels: "labels",
  "Draft labels": "labels",
  Assignees: "assignees",
  References: "references",
  "Modified files": "modifiedFiles",
  "Documentation links": "documentation",
  "Draft documentation links": "documentation",
  "Comment ids": "comments",
  Aliases: "aliases",
  "Gate ids": "gates",
  "Question option keys": "options",
  "Milestone task ids": "taskIds",
  "Decision adr ids": "adrs",
  "Decision supersedes ids": "supersedes",
};

const RULES: Readonly<Record<string, Fault>> = {
  gate_materialization_drift: {
    field: "gates",
    problem: "does not match the gate history",
  },
  gate_task_mismatch: {
    field: "gateEvents",
    problem: "belongs to another task",
  },
  "Question recommended key is not one of its options.": {
    field: "recommended",
    problem: "is not one of the options",
  },
  "An answered question needs an answer.": {
    field: "answer",
    problem: "is missing",
  },
  "A withdrawn question needs a withdrawal.": {
    field: "withdrawal",
    problem: "is missing",
  },
};

function ruleFault(message: string, raw: unknown): Fault {
  const duplicated = /^(.+) cannot contain duplicates\.$/u.exec(message)?.[1];
  if (duplicated !== undefined && Object.hasOwn(DUPLICATED, duplicated))
    return {
      field: DUPLICATED[duplicated] as string,
      problem: "holds the same value twice",
    };
  if (Object.hasOwn(RULES, message)) return RULES[message] as Fault;
  const record = raw as Record<string, unknown>;
  if (message === "check_item_index_mismatch") {
    const field = ["acceptanceCriteria", "definitionOfDone"].find((name) =>
      (record[name] as { index?: unknown }[]).some(
        (entry, index) => typeof entry !== "string" && entry.index !== index,
      ),
    );
    return {
      field: field ?? null,
      problem: "has an item whose index is not its position",
    };
  }
  if (Array.isArray(record.gateEvents) && record.gateEvents.length > 0)
    return { field: "gateEvents", problem: "is not a valid gate history" };
  return { field: null, problem: "breaks a rule of its kind" };
}

/** Up to three faults in one entry: the first names `field`. */
function joined(faults: readonly Fault[]): Fault {
  const [first, ...rest] = faults as [Fault, ...Fault[]];
  const more = rest
    .slice(0, 2)
    .map(({ field, problem }) =>
      field === null ? `; ${problem}` : `; field "${field}": ${problem}`,
    )
    .join("");
  const left = rest.length - 2;
  return {
    field: first.field,
    problem: `${first.problem}${more}${left > 0 ? `; and ${left} more` : ""}`,
  };
}

export interface StoredRecordKind<T> {
  readonly schema: z.ZodType;
  /** The kind's own check; it throws on a broken record. */
  readonly check: (raw: never) => T;
}

/**
 * Reads one record's content. A healthy one is returned, and its newer marks
 * go to `sink` when there is one. A broken one returns undefined and goes to
 * `broken`, or to `sink` alone as newer marks when it is also newer.
 */
export function readStoredRecord<T>(
  content: { readonly text: string } | { readonly raw: unknown },
  file: string,
  id: string | null,
  kind: StoredRecordKind<T>,
  broken: RecordProblem[],
  sink?: RecordSink,
): T | undefined {
  const fail = (fault: Fault) => {
    broken.push({ file, id, ...fault, value: null });
  };
  let raw: unknown;
  if ("raw" in content) raw = content.raw;
  else
    try {
      raw = JSON.parse(content.text);
    } catch {
      fail(notJson(content.text));
      return undefined;
    }
  try {
    const value = kind.check(raw as never);
    if (sink)
      for (const mark of newerMarks(raw, file, id)) sink.add(mark, false);
    return value;
  } catch (error) {
    const marks = newerMarks(raw, file, id);
    if (marks.length > 0) {
      broken.push(...marks);
      return undefined;
    }
    const parsed = kind.schema.safeParse(raw);
    fail(
      parsed.success
        ? ruleFault((error as Error).message, raw)
        : joined(
            parsed.error.issues.map((issue) => ({
              field: issue.path.length > 0 ? issue.path.join(".") : null,
              problem: issueText(issue, raw),
            })),
          ),
    );
    return undefined;
  }
}

/** OTSK-745: a file or folder of records that can't be opened, for `doctor`. */
export function unopened(path: string, id: string | null): RecordProblem {
  return {
    file: shownRecordPath(path),
    id,
    field: null,
    value: null,
    problem: "can't be opened",
  };
}

/** The fault of a file whose text is not what a record store can hold. */
export function unreadableFile(
  file: string,
  text: string,
  problem: string,
): RecordProblem {
  let fault: Fault = { field: null, problem };
  try {
    JSON.parse(text);
  } catch {
    fault = notJson(text);
  }
  return { file, id: null, ...fault, value: null };
}

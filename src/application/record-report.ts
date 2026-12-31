import { readStoredRecord } from "../domain/record-problems.ts";
import {
  originOf,
  type RecordProblem,
  type RecordSink,
} from "../domain/records.ts";
import {
  type TaskState,
  taskSchema,
  taskState,
} from "../domain/tasks/tasks.ts";
import { newerRecordHint, newerRecordMessage } from "./record-newer.ts";

export {
  originOf,
  type RecordProblem,
  type RecordSink,
  RecordUnreadableError,
  shownRecordPath,
} from "../domain/records.ts";

/**
 * OTSK-742: what a read command says about the records it could not read, or
 * could read although they are newer. Every text here is fixed: paths, field
 * names and allowed values, never a record's content.
 */

export const TASK_FOLDERS = ["tasks", "completed", "archive/tasks"] as const;
export const DRAFT_FOLDERS = ["drafts", "archive/drafts"] as const;
const FOLDER_ORDER = [
  ...TASK_FOLDERS,
  ...DRAFT_FOLDERS,
  "questions",
  "planning.json",
];

/** Whether a problem belongs to these folders. One in a place no command
 * knows, as a ref can hold, counts for every command. */
export function inFolders(...folders: readonly string[]) {
  return (problem: RecordProblem) => {
    const folder = folderOf(problem.file);
    return folders.includes(folder) || !FOLDER_ORDER.includes(folder);
  };
}

/** The `planning.json` entries of one list, by the list that holds them, and
 * the problems of the file. One in a place no command knows counts too. */
export function planningEntries(list: "milestones" | "decisions") {
  return (problem: RecordProblem) => {
    const { entry } = originOf(problem);
    const folder = folderOf(problem.file);
    if (!FOLDER_ORDER.includes(folder)) return true;
    return (
      folder === "planning.json" &&
      (entry === undefined || entry.startsWith(`${list}[`))
    );
  };
}

/** The record folder a shown path lies in, or `planning.json`. */
export function folderOf(file: string): string {
  const inside = file.replace(/^(?:\.quest|\.opum\/tasks)\//u, "");
  const slash = inside.lastIndexOf("/");
  return slash === -1 ? inside : inside.slice(0, slash);
}

export interface RecordScope {
  /** A `view` is complete for its record; `doctor` reports and succeeds. */
  readonly kind: "list" | "view" | "doctor";
  /** Whether the command reads this record at all. */
  readonly reads: (problem: RecordProblem) => boolean;
  /** Whether leaving it out makes the answer incomplete. */
  readonly lists?: (problem: RecordProblem) => boolean;
  /** The id a view asked for. */
  readonly wanted?: string;
}

/** The project's fixed lists, by task field, from its settings. */
export type AllowedValues = Readonly<
  Record<string, readonly string[] | undefined>
>;

function withAllowed(
  problem: RecordProblem,
  allowed: AllowedValues,
): RecordProblem {
  const values =
    problem.field !== null &&
    (TASK_FOLDERS as readonly string[]).includes(folderOf(problem.file))
      ? allowed[problem.field]
      : undefined;
  if (!values?.length || problem.problem === "newer_version") return problem;
  const more = problem.problem.indexOf("; ");
  return {
    ...problem,
    problem: `expected one of ${values.join(", ")}${more === -1 ? "" : problem.problem.slice(more)}`,
  };
}

const isNewer = (problem: RecordProblem) => problem.problem === "newer_version";

/** One broken record, as a sentence names it: a `planning.json` entry by its
 * id, or by its place in the list when it has none. */
function described(problem: RecordProblem): string {
  const where =
    folderOf(problem.file) === "planning.json"
      ? (problem.id ?? originOf(problem).entry)
      : undefined;
  const entry = where === undefined ? "" : `${where}: `;
  const what =
    problem.field === null
      ? problem.problem
      : `field "${problem.field}": ${problem.problem}`;
  return `${problem.file}: ${entry}${what}`;
}

function filesOf(problems: readonly RecordProblem[]): string[] {
  return [...new Set(problems.map((problem) => problem.file))];
}

/** How many records, counting each file and entry once. */
function recordCount(problems: readonly RecordProblem[]): number {
  return new Set(
    problems.map((problem) =>
      JSON.stringify([problem.file, problem.id, originOf(problem).entry]),
    ),
  ).size;
}

function counted(problems: readonly RecordProblem[]): string {
  const count = recordCount(problems);
  return `${count} ${count === 1 ? "record" : "records"} can't be read`;
}

/** The message, hint and `input` of every refusal about broken records. */
export function unreadableRefusal(
  records: readonly RecordProblem[],
  options: {
    readonly allowed?: AllowedValues;
    /** A strict command says what it had written. */
    readonly done?: string;
    /** The records are targets of a kept journal. */
    readonly journal?: boolean;
  } = {},
) {
  const shown = records.map((entry) =>
    withAllowed(entry, options.allowed ?? {}),
  );
  const newer = shown.filter(isNewer);
  const other = shown.filter((entry) => !isNewer(entry));
  const parts = [
    ...(other.length > 0 ? [`${other.map(described).join("; ")}.`] : []),
    ...(newer.length > 0 ? [newerRecordMessage(newer, null)] : []),
    ...(options.done ? [`${options.done}.`] : []),
  ];
  const repair =
    filesOf(other).length === 1
      ? "Repair this file, then retry. No other record needs a change."
      : "Repair these files, then retry. No other record needs a change.";
  const hint =
    newer.length === 0
      ? repair
      : `${newerRecordHint(newer)}${other.length > 0 ? ` Also repair ${filesOf(other).join(", ")}.` : ""}`;
  return {
    message: parts.join(" "),
    hint: options.journal
      ? `${hint} An interrupted command will then be finished and may replace this file; set a later updatedAt to keep your version.`
      : hint,
    input: { reason: "record_unreadable" as const, records: shown },
  };
}

/** `doctor`'s issues for broken records: one per record. Newer ones have their
 * own code. */
export function unreadableDoctorIssues(
  records: readonly RecordProblem[],
  allowed: AllowedValues,
) {
  return records
    .filter((entry) => !isNewer(entry))
    .map((entry) => withAllowed(entry, allowed))
    .map((entry) => ({
      code: "record_unreadable" as const,
      file: entry.file,
      id: entry.id,
      field: entry.field,
      value: entry.value,
      // Two entries without an id are told apart by their place.
      problem:
        entry.id === null && originOf(entry).entry
          ? `${originOf(entry).entry}: ${entry.problem}`
          : entry.problem,
      hint: unreadableRefusal([entry]).hint,
    }));
}

/** Collects what one command's partial reads met. */
export class RecordReport implements RecordSink {
  private readonly met = new Map<
    string,
    { readonly problem: RecordProblem; readonly broken: boolean }
  >();

  /** Set once there is a problem to show: a healthy read loads no settings. */
  allowed: AllowedValues = {};

  readonly doctor: RecordSink["doctor"];
  /** For `doctor`: each record's file, and the ids that two files hold. */
  readonly files = new Map<string, string>();
  readonly duplicates: {
    code: string;
    id: string;
    files: readonly string[];
  }[] = [];
  readonly unlisted: string[] = [];

  constructor(readonly scope: RecordScope) {
    if (scope.kind !== "doctor") return;
    this.doctor = {
      located: (id, file) => this.files.set(id, file),
      duplicate: (code, id, files) => {
        if (
          this.duplicates.some(
            (entry) =>
              entry.code === code &&
              entry.id === id &&
              entry.files.length === files.length &&
              entry.files.every((file, at) => file === files[at]),
          )
        )
          return;
        this.duplicates.push({ code, id, files });
      },
      unlisted: (folder) => this.unlisted.push(folder),
    };
  }

  add(problem: RecordProblem, broken: boolean): void {
    const key = [
      problem.file,
      problem.id,
      originOf(problem).entry,
      problem.field,
    ];
    this.met.set(JSON.stringify(key), { problem, broken });
  }

  /** What the command read, in folder order and then by file. */
  private read() {
    return [...this.met.values()]
      .filter((entry) => this.scope.reads(entry.problem))
      .sort((left, right) => {
        const folder = (entry: typeof left) =>
          FOLDER_ORDER.indexOf(folderOf(entry.problem.file));
        return (
          folder(left) - folder(right) ||
          (left.problem.file < right.problem.file
            ? -1
            : left.problem.file > right.problem.file
              ? 1
              : 0)
        );
      });
  }

  newer(): RecordProblem[] {
    return this.read()
      .map((entry) => entry.problem)
      .filter(isNewer);
  }

  broken(): RecordProblem[] {
    return this.read()
      .filter((entry) => entry.broken)
      .map((entry) => entry.problem);
  }

  /** The broken records that stand for the id a view asked for. A view that
   * found no healthy record also takes what hides every id. */
  wanted(found: boolean): RecordProblem[] {
    const id = this.scope.wanted?.toLowerCase();
    if (id === undefined) return [];
    return this.broken().filter(
      (entry) =>
        entry.id?.toLowerCase() === id ||
        // A `planning.json` that is unreadable as a whole hides every id. An
        // entry that is not an object is a problem of its place only.
        (!found &&
          originOf(entry).entry === undefined &&
          entry.id === null &&
          entry.field === null &&
          folderOf(entry.file) === "planning.json"),
    );
  }

  /** The envelope key, or nothing when there is nothing to say. */
  problems() {
    const broken = this.broken();
    const newer = this.newer();
    if (broken.length === 0 && newer.length === 0) return undefined;
    const lists = this.scope.lists ?? (() => true);
    const left =
      this.scope.kind === "view" ? [] : broken.filter((entry) => lists(entry));
    return {
      recordProblems: {
        incomplete: left.length > 0,
        unreadable: broken
          .filter((entry) => !isNewer(entry))
          .map((entry) => withAllowed(entry, this.allowed)),
        newer,
      },
      footer:
        left.length > 0 ? `Incomplete: ${counted(left)}.\n` : ("" as string),
      /** Set when the answer leaves records out: exit 6. */
      failure:
        left.length > 0 && this.scope.kind === "list"
          ? unreadableRefusal(left, { allowed: this.allowed })
          : undefined,
      warning:
        broken.length > 0
          ? `Warning: ${counted(broken)}: ${filesOf(broken).join(", ")}.`
          : `Warning: ${newerRecordMessage(newer, null)} ${newerRecordHint(newer)}`,
      files: filesOf(broken),
    };
  }
}

/**
 * A task record's content read from Git: the task, or what is wrong with it.
 * `report` gets the broken record, or the newer marks of a healthy one.
 */
export function taskFromText(
  text: string,
  path: string,
  report?: RecordSink,
):
  | { readonly task: TaskState }
  | { readonly task?: undefined; readonly fault: string } {
  const broken: RecordProblem[] = [];
  const task = readStoredRecord(
    { text },
    path,
    path.slice(path.lastIndexOf("/") + 1, -".json".length),
    { schema: taskSchema, check: taskState },
    broken,
    report,
  );
  if (task) return { task };
  if (report) for (const problem of broken) report.add(problem, true);
  return {
    fault: broken
      .map((problem) =>
        isNewer(problem)
          ? newerRecordMessage([problem], null)
          : described(problem).slice(problem.file.length + 2),
      )
      .join(" "),
  };
}

/** The top of a board export that leaves records out. */
export function incompleteBoardNote(report: RecordReport): string {
  const found = report.problems();
  return found?.recordProblems.incomplete
    ? `> ${found.footer.trimEnd().slice(0, -1)}: ${found.files.join(", ")}.\n\n`
    : "";
}

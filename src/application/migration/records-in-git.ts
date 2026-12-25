import { existsSync } from "node:fs";
import { join, posix } from "node:path";

import { COMMAND_NAME } from "../../domain/command-name.ts";
import {
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import {
  findGitEntry,
  fold,
  git,
  gitCommand,
  gitFailureReason,
  listNames,
  nameList,
  renameCommands,
  shellQuote,
} from "./data-directory-migrate.ts";

/**
 * OTSK-723: task records that the move from `.quest/` left out of Git. Records
 * are compared by id (the file name, ignoring case): what Git held in `.quest/`
 * directly before the commit that moved it, against that commit, the index and
 * the disk. Nothing is written here; the commands are for the user.
 */

interface IgnoreRule {
  readonly file: string;
  readonly line: number;
  readonly pattern: string;
}

export interface RecordIssue {
  readonly code:
    | "task_record_not_in_git"
    | "task_record_misspelled"
    | "task_record_lost_in_migration"
    | "git_records_unreadable";
  readonly taskId?: string;
  readonly path?: string;
  readonly ignoredBy?: IgnoreRule;
  readonly commands?: readonly string[];
  readonly hint: string;
}

/** Whether the comparison ran and was complete; `--json` carries it. */
export type RecordsCheck =
  | { readonly checked: true }
  | {
      readonly checked: false;
      readonly reason:
        | "shallow-clone"
        | "not-a-git-repository"
        | "no-commit"
        | "no-data-directory"
        | "git-gave-no-answer";
      readonly hint: string;
    };

export interface RecordsResult {
  readonly issues: readonly RecordIssue[];
  readonly check: RecordsCheck;
}

type Reason = Extract<RecordsCheck, { checked: false }>["reason"];

const notChecked = (reason: Reason, hint: string): RecordsResult => ({
  issues: [],
  check: { checked: false, reason, hint },
});

const checked = (issues: readonly RecordIssue[] = []): RecordsResult => ({
  issues,
  check: { checked: true },
});

/** Git gave no answer, or one that cannot be true. */
class Unreadable extends Error {}

const RECORD = /^(tasks|completed|drafts|archive\/tasks|archive\/drafts)$/u;

interface TaskRecord {
  readonly path: string;
  /** Below the data directory, as spelled. */
  readonly folder: string;
  readonly name: string;
}

/** The records among `paths` below the data directory `data`, by id. */
function records(
  paths: readonly string[],
  data: string,
): Map<string, TaskRecord> {
  const found = new Map<string, TaskRecord>();
  for (const path of paths) {
    if (!fold(path).startsWith(`${data}/`)) continue;
    const rest = path.slice(data.length + 1);
    const folder = posix.dirname(rest);
    const name = posix.basename(rest);
    if (RECORD.test(fold(folder)) && fold(name).endsWith(".json"))
      found.set(fold(name.slice(0, -5)), { path, folder, name });
  }
  return found;
}

const idOf = (record: TaskRecord): string => record.name.slice(0, -5);

const count = (items: readonly unknown[]): string =>
  `${items.length} task ${items.length === 1 ? "record" : "records"}`;

export async function recordsInGit(
  root: string,
  cwd: string,
): Promise<RecordsResult> {
  if (findGitEntry(root) === null)
    return notChecked("not-a-git-repository", "This is not a Git repository.");
  if (!existsSync(join(root, NEW_DATA_DIRECTORY)))
    return notChecked(
      "no-data-directory",
      `There is no ${NEW_DATA_DIRECTORY}/ to compare.`,
    );
  try {
    return await compare(root, cwd);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    const hint = `Could not check whether all records are in Git: ${error.message}. This is not an all-clear.`;
    return {
      issues: [{ code: "git_records_unreadable", hint }],
      check: { checked: false, reason: "git-gave-no-answer", hint },
    };
  }
}

async function compare(root: string, cwd: string): Promise<RecordsResult> {
  // These change what a pathspec matches, also the ones given here.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^GIT_(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS$/iu.test(key),
    ),
  );
  const ask = (args: readonly string[], input?: string) =>
    git(root, args, input, undefined, env);
  const run = (args: readonly string[], input?: string): string => {
    const result = ask(args, input);
    if (result.code !== 0 || result.error !== null)
      throw new Unreadable(
        `git ${args.join(" ")} failed: ${gitFailureReason(result)}`,
      );
    return result.stdout;
  };
  const list = (args: readonly string[]) =>
    run(args)
      .split("\0")
      .filter((entry) => entry.length > 0);
  /** The files of a folder that is known to exist, so never none. */
  const tree = (rev: string, folder: string) => {
    const paths = list([
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      rev,
      "--",
      folder,
    ]);
    if (paths.length === 0)
      throw new Unreadable(`git ls-tree listed nothing in ${rev}:${folder}`);
    return paths;
  };
  /** Which of these objects exist; git answers one line for each. */
  const exist = (names: readonly string[]) => {
    const lines = run(
      ["cat-file", "--batch-check"],
      `${names.join("\n")}\n`,
    ).split("\n");
    return names.map((name, at) => {
      const line = lines[at] ?? "";
      if (line.endsWith(" missing")) return false;
      if (/^[0-9a-f]{40,64} [a-z]+ \d+$/u.test(line)) return true;
      throw new Unreadable(`git cat-file gave no answer for ${name}`);
    });
  };
  /** A clone without the whole history. */
  const isShallow = (): boolean => {
    const said = run(["rev-parse", "--is-shallow-repository"]).trim();
    if (said !== "true" && said !== "false")
      throw new Unreadable("git rev-parse did not say if the clone is shallow");
    return said === "true";
  };
  const shallow = () =>
    notChecked(
      "shallow-clone",
      `This clone is shallow, so the commit that moved ${LEGACY_DATA_DIRECTORY}/ may be missing from it. For the answer run \`${gitCommand(cwd, root, ["fetch", "--unshallow"])}\`, then \`${COMMAND_NAME} doctor\` again.`,
    );

  const index = list([
    "ls-files",
    "-z",
    "--",
    `:(icase)${LEGACY_DATA_DIRECTORY}`,
    `:(icase)${NEW_DATA_DIRECTORY}`,
  ]);
  const head = ask(["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
  if (head.code === 1 && head.error === null) {
    run(["symbolic-ref", "-q", "HEAD"]);
    return notChecked(
      "no-commit",
      "There is no commit yet, so there is nothing from before to compare with.",
    );
  }
  if (head.code !== 0 || head.stdout.trim() === "")
    throw new Unreadable(
      `git rev-parse gave no HEAD: ${gitFailureReason(head)}`,
    );

  const [oldAtHead, newAtHead] = exist([
    `HEAD:./${LEGACY_DATA_DIRECTORY}`,
    `HEAD:./${NEW_DATA_DIRECTORY}`,
  ]);
  const inNew = index.filter((path) =>
    fold(path).startsWith(`${NEW_DATA_DIRECTORY}/`),
  );
  if (newAtHead && inNew.length === 0)
    throw new Unreadable(
      `git ls-files listed nothing under ${NEW_DATA_DIRECTORY}/, which HEAD holds`,
    );

  let base = "HEAD";
  let moved: string | null = null;
  let inMove: string[] = [];
  if (oldAtHead) {
    // Nothing of a move is staged.
    if (index.length === 0) return checked();
  } else {
    const since = ["HEAD", "--", LEGACY_DATA_DIRECTORY];
    moved = run(["rev-list", "-1", ...since]).trim();
    if (moved === "") {
      if (run(["rev-list", "--count", ...since]).trim() !== "0")
        throw new Unreadable(
          `git rev-list did not name the commit that moved ${LEGACY_DATA_DIRECTORY}/`,
        );
      return isShallow() ? shallow() : checked();
    }
    base = `${moved}^`;
    const [before, after] = exist([
      `${base}:./${LEGACY_DATA_DIRECTORY}`,
      `${moved}:./${NEW_DATA_DIRECTORY}`,
    ]);
    if (!before)
      throw new Unreadable(
        `the history before commit ${moved.slice(0, 7)} does not hold ${LEGACY_DATA_DIRECTORY}/`,
      );
    // A commit that only took the old folder away moved nothing.
    if (!after && inNew.length === 0) return checked();
    if (after) inMove = tree(moved, NEW_DATA_DIRECTORY);
  }

  const before = records(
    tree(base, LEGACY_DATA_DIRECTORY),
    LEGACY_DATA_DIRECTORY,
  );
  const indexed = records(inNew, NEW_DATA_DIRECTORY);
  const held = new Set([
    ...indexed.keys(),
    ...records(index, LEGACY_DATA_DIRECTORY).keys(),
    ...records(inMove, NEW_DATA_DIRECTORY).keys(),
  ]);
  let gone = [...before].filter(([id]) => !held.has(id));

  /** Git's spelling before the move, where the record still is in that folder. */
  const wanted = (was: TaskRecord, is: TaskRecord): string =>
    posix.join(
      NEW_DATA_DIRECTORY,
      fold(was.folder) === fold(is.folder) ? was.folder : fold(is.folder),
      was.name,
    );
  const misspelled = [...before].flatMap(([id, was]) => {
    const is = indexed.get(id);
    return is && wanted(was, is).normalize("NFC") !== is.path.normalize("NFC")
      ? [{ record: was, path: is.path, want: wanted(was, is) }]
      : [];
  });

  const disk =
    gone.length === 0 ? [] : await listNames(root, NEW_DATA_DIRECTORY);
  const onDisk = records(disk, NEW_DATA_DIRECTORY);
  const absent = gone.filter(([id]) => !onDisk.has(id));
  if (absent.length > 0 && moved !== null) {
    // Added again after the move and then removed: that was on purpose.
    const added = records(
      run([
        "log",
        "--format=",
        "--name-only",
        "--relative",
        "--no-renames",
        "--diff-filter=A",
        "-z",
        `${moved}..HEAD`,
        "--",
        NEW_DATA_DIRECTORY,
      ]).split(/[\0\n]/u),
      NEW_DATA_DIRECTORY,
    );
    gone = gone.filter(([id]) => onDisk.has(id) || !added.has(id));
  }

  const issues: RecordIssue[] = [];
  const nowhere = gone.filter(([id]) => !onDisk.has(id)).map(([, was]) => was);
  const [example] = nowhere;
  if (example) {
    const rev = moved === null ? "HEAD" : `${moved.slice(0, 12)}^`;
    const show = gitCommand(cwd, root, [
      "show",
      shellQuote(
        `${rev}:./${LEGACY_DATA_DIRECTORY}/${example.folder}/${example.name}`,
      ),
    ]);
    const hint = `${count(nowhere)} that Git held before ${moved === null ? "the move" : `commit ${moved.slice(0, 7)} moved ${LEGACY_DATA_DIRECTORY}/`} ${nowhere.length === 1 ? "is" : "are"} neither in Git nor on this disk: ${nameList(nowhere.map(idOf))}. This version can't tell where they are. First run doctor on the computer that ran migrate; its copies may be newer. The last version in Git of the first one: ${show}`;
    for (const was of nowhere)
      issues.push({
        code: "task_record_lost_in_migration",
        taskId: idOf(was),
        hint,
      });
  }

  const lost = gone.flatMap(([id, was]) => {
    const is = onDisk.get(id);
    return is ? [{ record: was, path: is.path, want: wanted(was, is) }] : [];
  });
  if (lost.length === 0 && misspelled.length === 0) return checked(issues);

  // The spelling Git's index will have after `git add`: its own where it
  // already holds a folder or file and ignores case, else the disk's.
  const setting = run([
    "config",
    "--bool",
    "--default",
    "false",
    "core.ignorecase",
  ]).trim();
  if (setting !== "true" && setting !== "false")
    throw new Unreadable("git config gave no answer for core.ignorecase");
  const foldsCase = setting === "true";
  const spelled = new Map<string, string>();
  for (const path of inNew) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1)
      spelled.set(
        fold(parts.slice(0, depth).join("/")),
        parts[depth - 1] ?? "",
      );
  }
  const predicted = (path: string): string => {
    const parts: string[] = [];
    for (const part of path.split("/")) {
      const known = spelled.get(fold([...parts, part].join("/")));
      parts.push(foldsCase && known !== undefined ? known : part);
    }
    return parts.join("/");
  };
  const renames = new Map<
    string,
    { from: string; to: string; folder: boolean }
  >();
  for (const { path, want } of [
    ...misspelled,
    ...lost.map((l) => ({ ...l, path: predicted(l.path) })),
  ]) {
    const is = path.split("/");
    const to = want.split("/");
    const at = is.findIndex(
      (part, i) => part.normalize("NFC") !== (to[i] ?? "").normalize("NFC"),
    );
    if (at === -1) continue;
    const from = is.slice(0, at + 1).join("/");
    renames.set(fold(from), {
      from,
      to: to.slice(0, at + 1).join("/"),
      folder: at < is.length - 1,
    });
  }
  const names = new Set(
    [...(await listNames(root, NEW_DATA_DIRECTORY)), ...inNew].map(fold),
  );
  const taken = (name: string) =>
    names.has(fold(name)) ||
    [...names].some((other) => other.startsWith(`${fold(name)}/`));
  const commands = [
    gitCommand(cwd, root, ["add", "-A", "--", NEW_DATA_DIRECTORY]),
  ];
  for (const { from, to, folder } of [...renames.values()].slice(0, 5))
    commands.push(...renameCommands(cwd, root, from, to, folder, taken));

  const ignored = new Map<string, IgnoreRule>();
  if (lost.length > 0) {
    const probe = ask(
      ["check-ignore", "-v", "-z", "--stdin"],
      `${lost.map((l) => l.path).join("\0")}\0`,
    );
    // 1 means that none of them is ignored; anything else is no answer.
    if ((probe.code !== 0 && probe.code !== 1) || probe.error !== null)
      throw new Unreadable(
        `git check-ignore failed: ${gitFailureReason(probe)}`,
      );
    const fields = probe.stdout.split("\0");
    for (let at = 0; at + 3 < fields.length; at += 4) {
      const [file = "", line = "", pattern = "", path = ""] = fields.slice(at);
      if (!pattern.startsWith("!"))
        ignored.set(path, { file, line: Number(line), pattern });
    }
  }
  const rules = [
    ...new Set(
      [...ignored.values()].map(
        (rule) =>
          `line ${rule.line} of ${shellQuote(rule.file)} (${rule.pattern})`,
      ),
    ),
  ];
  const lostPaths = new Set(lost.map((l) => fold(l.path)));
  const also =
    lost.length === 0
      ? []
      : list([
          "ls-files",
          "-z",
          "--others",
          "--exclude-standard",
          "--",
          NEW_DATA_DIRECTORY,
        ]).filter((path) => !lostPaths.has(fold(path)));
  const hint = [
    rules.length === 0
      ? ""
      : `First remove ${rules.join(", ")}. Until then git add reports success and adds nothing.`,
    lost.length === 0
      ? ""
      : `${count(lost)} ${lost.length === 1 ? "is" : "are"} on this disk but not in Git: ${nameList(lost.map((l) => idOf(l.record)))}. A clone will not have ${lost.length === 1 ? "it" : "them"}.`,
    misspelled.length === 0
      ? ""
      : `${count(misspelled)} ${misspelled.length === 1 ? "is" : "are"} in Git under a name that differs in upper/lower case from the one before the move: ${nameList(misspelled.map((m) => idOf(m.record)))}. A disk that distinguishes case reads other files there.`,
    also.length === 0 ? "" : `The first command also adds: ${nameList(also)}.`,
    renames.size > 5
      ? "The commands are for the first five names; run doctor again after them."
      : "",
    // Commands last and one a line: sh, PowerShell and cmd all read that.
    `Run these commands one by one, then commit. Run: ${commands.join("\n")}`,
  ]
    .filter((part) => part !== "")
    .join(" ");
  for (const [code, found] of [
    ["task_record_not_in_git", lost],
    ["task_record_misspelled", misspelled],
  ] as const)
    for (const { record, path } of found) {
      const ignoredBy = ignored.get(path);
      issues.push({
        code,
        taskId: idOf(record),
        path,
        ...(ignoredBy ? { ignoredBy } : {}),
        commands,
        hint,
      });
    }
  return checked(issues);
}

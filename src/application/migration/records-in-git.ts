import { existsSync, realpathSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";

import { COMMAND_NAME } from "../../domain/command-name.ts";
import { shellQuote } from "../../domain/shell-quote.ts";
import { orderIds } from "../../domain/id-order.ts";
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
  listedExactly,
  listNames,
  nameList,
  renameCommands,
} from "./data-directory-migrate.ts";
import {
  noCommand,
  recordAt,
  records,
  type TaskRecord,
  twoSpellings,
} from "./record-names.ts";

/**
 * OTSK-723: task records that the move from `.quest/` left out of Git. Records
 * are compared by id (the file name, ignoring case): what Git held before the
 * commit that moved them and in it, against the index and the disk. Nothing is
 * written here; the commands are for the user.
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
    | "task_record_spelled_twice"
    | "git_records_unreadable";
  readonly taskId?: string;
  readonly path?: string;
  readonly ignoredBy?: IgnoreRule;
  readonly commands?: readonly string[];
  readonly hint: string;
}

type Reason =
  | "shallow-clone"
  | "not-a-git-repository"
  | "no-commit"
  | "no-data-directory"
  | "git-gave-no-answer";

/** Whether the comparison ran and was complete; `--json` carries it. */
export type RecordsCheck =
  | { readonly checked: true }
  | {
      readonly checked: false;
      readonly reason: Reason;
      readonly hint: string;
    };

export interface RecordsResult {
  readonly issues: readonly RecordIssue[];
  readonly check: RecordsCheck;
}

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

const count = (items: readonly unknown[]): string =>
  `${items.length} task ${items.length === 1 ? "record" : "records"}`;

const are = (items: readonly unknown[]): string =>
  items.length === 1 ? "is" : "are";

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
  const ask = (args: readonly string[], input?: string) =>
    git(root, args, input);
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
  /** The size of each object, or null where there is none. */
  const sizes = (names: readonly string[]) => {
    const lines = run(
      ["cat-file", "--batch-check"],
      `${names.join("\n")}\n`,
    ).split("\n");
    return names.map((name, at) => {
      const line = lines[at] ?? "";
      if (line.endsWith(" missing")) return null;
      const size = /^[0-9a-f]{40,64} [a-z]+ (\d+)$/u.exec(line)?.[1];
      if (size === undefined)
        throw new Unreadable(`git cat-file gave no answer for ${name}`);
      return Number(size);
    });
  };
  /** The files of the workspace's folder `name` in a commit, in whatever
   * upper/lower case the commit spells it. */
  const tree = (rev: string, name: string): string[] => {
    // No folder, or an empty one, has nothing to list.
    if (!sizes([`${rev}:./`])[0]) return [];
    const ls = (...args: string[]) => {
      const found = list(["ls-tree", "-z", "--name-only", ...args]);
      if (found.length === 0)
        throw new Unreadable(`git ls-tree listed nothing in ${rev}`);
      return found;
    };
    return ls(rev)
      .filter((entry) => fold(entry) === name)
      .flatMap((entry) => ls("-r", rev, "--", entry));
  };
  /** git's `true` or `false`; anything else is no answer. */
  const yes = (args: readonly string[]): boolean => {
    const said = run(args).trim();
    if (said !== "true" && said !== "false")
      throw new Unreadable(`git ${args.join(" ")} gave no answer`);
    return said === "true";
  };
  /** Where the history names no move: a shallow clone may simply lack it. */
  const noMove = () =>
    yes(["rev-parse", "--is-shallow-repository"])
      ? notChecked(
          "shallow-clone",
          `This clone is shallow, so the commit that moved ${LEGACY_DATA_DIRECTORY}/ may be missing from it. For the answer run \`${gitCommand(cwd, root, ["fetch", "--unshallow"])}\`, then \`${COMMAND_NAME} doctor\` again.`,
        )
      : checked();

  const index = list([
    "ls-files",
    "-z",
    "--",
    `:(icase)${LEGACY_DATA_DIRECTORY}`,
    `:(icase)${NEW_DATA_DIRECTORY}`,
  ]);
  const inNew = index.filter((path) =>
    fold(path).startsWith(`${NEW_DATA_DIRECTORY}/`),
  );
  const pairs = twoSpellings(inNew);
  if (pairs.length > 0) {
    const rest = pairs.length - 5;
    const more = rest > 0 ? `, and ${rest} more` : "";
    const hint = noCommand(pairs, more, cwd, root);
    return checked(
      pairs.map(([path = ""]) => ({
        code: "task_record_spelled_twice",
        ...(recordAt(path) ? { taskId: recordAt(path)?.id } : {}),
        path,
        commands: [],
        hint,
      })),
    );
  }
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

  if (sizes([`HEAD:./${NEW_DATA_DIRECTORY}`])[0] !== null && inNew.length === 0)
    throw new Unreadable(
      `git ls-files listed nothing under ${NEW_DATA_DIRECTORY}/, which HEAD holds`,
    );

  let base = "HEAD";
  let moved: string | null = null;
  let inMove: string[] = [];
  /** The first commit that moved, and what Git held in `.quest/` before it. */
  let first: string | null = null;
  let early: string[] = [];
  if (tree("HEAD", LEGACY_DATA_DIRECTORY).length > 0) {
    // Nothing of a move is staged.
    if (index.length === 0) return checked();
  } else {
    const since = ["HEAD", "--", `:(icase)${LEGACY_DATA_DIRECTORY}`];
    if (run(["rev-list", "--count", ...since]).trim() === "0") return noMove();
    moved = run(["rev-list", "-1", ...since]).trim();
    if (moved === "")
      throw new Unreadable(
        `git rev-list did not name the commit that moved ${LEGACY_DATA_DIRECTORY}/`,
      );
    base = `${moved}^`;
    inMove = tree(moved, posix.dirname(NEW_DATA_DIRECTORY)).filter((path) =>
      fold(path).startsWith(`${NEW_DATA_DIRECTORY}/`),
    );
    // `.quest/` brought back and removed again must not hide the first move.
    const revs = run([
      ...["log", "--format=%H", "--reverse", "--no-renames"],
      ...["--diff-filter=D", ...since],
    ])
      .split("\n")
      .filter(Boolean);
    const held = sizes(revs.map((rev) => `${rev}:./${NEW_DATA_DIRECTORY}`));
    first = revs[held.findIndex((size) => size !== null)] ?? null;
    if (first !== null && first !== moved)
      early = tree(`${first}^`, LEGACY_DATA_DIRECTORY);
  }
  const old = tree(base, LEGACY_DATA_DIRECTORY);
  if (old.length === 0)
    throw new Unreadable(
      `the history before commit ${moved?.slice(0, 7)} does not hold ${LEGACY_DATA_DIRECTORY}/`,
    );
  // Only a commit that itself holds the new folder moved anything.
  if (moved !== null && inMove.length + early.length === 0) return checked();

  // The later spelling and folder of a record wins.
  const before = records([...early, ...old], LEGACY_DATA_DIRECTORY);
  const indexed = records(inNew, NEW_DATA_DIRECTORY);
  const inOld = records(index, LEGACY_DATA_DIRECTORY);
  /** Held before the move or in it, and now in no record folder of Git. */
  let gone = [
    ...new Map([...records(inMove, NEW_DATA_DIRECTORY), ...before]),
  ].filter(([id]) => !indexed.has(id) && !inOld.has(id));
  const onDisk = records(
    gone.length === 0 ? [] : await listNames(root, NEW_DATA_DIRECTORY),
    NEW_DATA_DIRECTORY,
  );
  if (gone.length > 0 && moved !== null) {
    // Deleted by a later commit was on purpose; staged so, only with no file.
    const deleted = [
      "--name-only",
      "--relative",
      "--no-renames",
      "--diff-filter=D",
      "-z",
    ];
    const paths = ["--", NEW_DATA_DIRECTORY];
    const removedSince = (from: string) =>
      records(
        [
          ...run([
            ...["log", "--format=", ...deleted, `${from}..HEAD`],
            ...paths,
          ]).split(/[\0\n]/u),
          ...list(["diff", "--cached", ...deleted, ...paths]).filter(
            (path) => !onDisk.has(fold(recordAt(path)?.id ?? "")),
          ),
        ],
        NEW_DATA_DIRECTORY,
      );
    // Where `moved^` had the new folder already, `first` was the move.
    const later = sizes([`${moved}^:./${NEW_DATA_DIRECTORY}`])[0] !== null;
    const removed = removedSince(later ? (first ?? moved) : moved);
    // Only for a record of the first move alone does an earlier one count.
    const earlier = first === null ? removed : removedSince(first);
    const late = new Map([
      ...records(old, LEGACY_DATA_DIRECTORY),
      ...records(inMove, NEW_DATA_DIRECTORY),
    ]);
    gone = gone.filter(([id]) => !(late.has(id) ? removed : earlier).has(id));
  }
  // The issues and their hints name the records in the one order of ids.
  gone.sort(([left], [right]) => orderIds(left, right));

  /** Git's spelling before the move, where the record still is in that folder. */
  const wanted = (was: TaskRecord, is: TaskRecord): string =>
    posix.join(
      NEW_DATA_DIRECTORY,
      fold(was.folder) === fold(is.folder) ? was.folder : fold(is.folder),
      posix.basename(was.path),
    );
  // Path by path: one id in two record folders must not hide the other.
  const misspelled = inNew.flatMap((path) => {
    const is = recordAt(path);
    const was = is && before.get(fold(is.id));
    return is &&
      was &&
      wanted(was, is).normalize("NFC") !== path.normalize("NFC")
      ? [{ record: was, path, want: wanted(was, is) }]
      : [];
  });
  misspelled.sort((left, right) => orderIds(left.record.id, right.record.id));

  const issues: RecordIssue[] = [];
  const missing = gone
    .filter(([id]) => !onDisk.has(id))
    .map(([, was]) => was)
    // A draft may have been promoted or deleted, so a really lost one is missed.
    .filter((was) => !fold(was.folder).endsWith("drafts"));
  const [example] = missing;
  if (example !== undefined) {
    const mover = old.includes(example.path) ? moved : first;
    const rev = mover === null ? "HEAD" : `${mover.slice(0, 12)}^`;
    const from = before.has(fold(example.id)) ? rev : moved?.slice(0, 12);
    const hint = `${count(missing)} that Git held before ${mover === null ? "the move" : `commit ${mover.slice(0, 7)} moved ${LEGACY_DATA_DIRECTORY}/`} ${are(missing)} neither in Git nor on this disk: ${nameList(missing.map((was) => was.id))}. This version can't tell where they are. First run doctor on the computer that ran migrate; its copies may be newer. The last version in Git of the first one: ${gitCommand(cwd, root, ["show", shellQuote(`${from}:./${example.path}`)])}`;
    for (const { id: taskId } of missing)
      issues.push({ code: "task_record_lost_in_migration", taskId, hint });
  }

  const lost = gone.flatMap(([id, was]) => {
    const is = onDisk.get(id);
    return is ? [{ record: was, path: is.path, want: wanted(was, is) }] : [];
  });
  if (lost.length === 0 && misspelled.length === 0) return checked(issues);

  // The spelling Git's index will have after `git add`: its own where it
  // already holds a folder or file and ignores case, else the disk's.
  const foldsCase = yes([
    "config",
    "--bool",
    "--default",
    "false",
    "core.ignorecase",
  ]);
  const spelled = new Map<string, string>();
  for (const path of foldsCase ? inNew : []) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1)
      spelled.set(
        fold(parts.slice(0, depth).join("/")),
        parts[depth - 1] ?? "",
      );
  }
  const predicted = (path: string): string => {
    const parts: string[] = [];
    for (const part of path.split("/"))
      parts.push(spelled.get(fold([...parts, part].join("/"))) ?? part);
    return parts.join("/");
  };
  const added = lost.map((l) => ({ ...l, path: predicted(l.path) }));
  const renames = new Map<
    string,
    { from: string; to: string; folder: boolean }
  >();
  for (const { path, want } of [...misspelled, ...added]) {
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
  const moves: string[][] = [];
  const clashes: string[][] = [];
  let more = false;
  for (const { from, to, folder } of renames.values()) {
    // Each comparison reads folders, and five are enough to act on.
    if (moves.length + clashes.length === 5) {
      more = true;
      break;
    }
    // Both there under exactly these names: the disk tells them apart.
    if ((await listedExactly(root, from)) && (await listedExactly(root, to)))
      clashes.push([from, to]);
    else moves.push(renameCommands(cwd, root, from, to, folder, taken));
  }
  const inTasks = ["--", NEW_DATA_DIRECTORY];
  const commands =
    clashes.length > 0
      ? []
      : [
          ...(lost.length > 0
            ? [gitCommand(cwd, root, ["add", "-A", ...inTasks])]
            : []),
          ...moves.flat(),
        ];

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
  const top =
    ignored.size === 0 ? root : run(["rev-parse", "--show-toplevel"]).trim();
  const rules = [...ignored.values()].map((rule) => {
    const full = resolve(top, rule.file);
    const inside = relative(realpathSync.native(root), full)
      .replaceAll("\\", "/")
      .split("/");
    const where = `line ${rule.line} of`;
    // A rule of this workspace can go; one from outside it affects more.
    return inside[0] === ".." || inside[0] === ".git"
      ? `First stop ${where} ${shellQuote(full.replaceAll("\\", "/"))} (${rule.pattern}) from applying here; that file affects more than this workspace.`
      : `First remove ${where} ${shellQuote(inside.join("/"))} (${rule.pattern}).`;
  });
  const hint = [
    ...new Set(rules),
    rules.length === 0
      ? ""
      : "Until then git add reports success and adds nothing.",
    lost.length === 0
      ? ""
      : `${count(lost)} ${are(lost)} on this disk but not in Git: ${nameList(lost.map((l) => l.record.id))}. A clone will not have ${lost.length === 1 ? "it" : "them"}.`,
    misspelled.length === 0
      ? ""
      : `${count(misspelled)} ${are(misspelled)} in Git under a name that differs in upper/lower case from the one before the move: ${nameList(misspelled.map((m) => m.record.id))}. A disk that distinguishes case reads other files there.`,
    clashes.length === 0
      ? ""
      : noCommand(clashes, more ? ", and there may be more" : "", cwd, root),
    lost.length === 0 || commands.length === 0
      ? ""
      : `The first command adds everything in ${NEW_DATA_DIRECTORY}: new, changed and deleted. To see that before, run \`${gitCommand(cwd, root, ["status", "--porcelain", "--untracked-files=all", ...inTasks])}\`.`,
    more && commands.length > 0
      ? "The commands are for the first five moves; run doctor again after them."
      : "",
    // Commands last and one a line: sh, PowerShell and cmd all read that.
    commands.length === 0
      ? ""
      : `Run these commands one by one, then commit. Run: ${commands.join("\n")}`,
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
        taskId: record.id,
        path,
        ...(ignoredBy ? { ignoredBy } : {}),
        commands,
        hint,
      });
    }
  return checked(issues);
}

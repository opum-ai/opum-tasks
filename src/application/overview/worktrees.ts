/**
 * OTSK-765: `overview --worktrees`, one read of the tasks, questions and ideas
 * of every worktree, uncommitted ones included. A copy whose exact content the
 * main branch had before is older and drops out. No other winner is picked.
 * It writes nothing and needs no network.
 *
 * OTSK-767: where no read worktree stands at main's commit, main itself is one
 * more source, read from Git -- one `ls-tree -r` and one `cat-file --batch` --
 * and takes part under the same rules, with `worktree: null` in `from`.
 */
import { access, constants, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { cleanAddresses } from "../../domain/clean-addresses.ts";
import { DATA_DIRECTORIES } from "../../domain/data-directory.ts";
import {
  questionRecord,
  questionRecordSchema,
} from "../../domain/questions/questions.ts";
import {
  readStoredRecord,
  type StoredRecordKind,
} from "../../domain/record-problems.ts";
import type { RecordProblem } from "../../domain/records.ts";
import {
  compareTaskIds,
  draftSchema,
  draftState,
  taskSchema,
  taskState,
} from "../../domain/tasks/tasks.ts";
import type { ListedWorktree, WorktreeReadPort } from "../../ports/git.ts";
import { cleanRecordForDisplay } from "../clean-record.ts";

type Kind = "task" | "question" | "draft";

const KINDS: Record<Kind, StoredRecordKind<unknown>> = {
  task: { schema: taskSchema, check: taskState },
  question: { schema: questionRecordSchema, check: questionRecord },
  draft: { schema: draftSchema, check: draftState },
};

const FOLDERS: Record<string, Kind> = {
  tasks: "task",
  completed: "task",
  "archive/tasks": "task",
  questions: "question",
  drafts: "draft",
  "archive/drafts": "draft",
};

const RECORD_PATH = new RegExp(
  `^(?:${DATA_DIRECTORIES.join("|").replaceAll(".", "\\.")})/(${Object.keys(FOLDERS).join("|")})/([^/]+)\\.json$`,
  "u",
);

/** `task WF-1`, and nothing for a path that holds no record. */
function recordKey(path: string): string | undefined {
  const found = RECORD_PATH.exec(path);
  return found ? `${FOLDERS[found[1] as string]} ${found[2]}` : undefined;
}

/** The folder and the content: the same content in another folder is another
 * state, because `draft archive` changes nothing else. */
function versionOf(path: string, oid: string): string {
  return `${RECORD_PATH.exec(path)?.[1]} ${oid}`;
}

/** Only a file or folder that is gone, not one that can't be read. */
const isGone = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "");

export interface CopySource {
  readonly worktree: string | null;
  readonly branch: string | null;
  readonly commit: string | null;
  readonly uncommitted: boolean;
}

interface Copy {
  readonly from: CopySource;
  /** The path from the worktree's top. */
  readonly path: string;
}

export type ViewedRecord =
  | {
      readonly id: string;
      readonly differs: false;
      readonly from: CopySource;
      readonly record: unknown;
    }
  | {
      readonly id: string;
      readonly differs: true;
      readonly copies: readonly {
        readonly from: CopySource;
        readonly record: unknown;
      }[];
    };

export interface Unread {
  readonly worktree: string | null;
  readonly file?: string;
  readonly reason: string;
}

export interface WorktreeOverview {
  readonly worktrees: readonly Omit<CopySource, "uncommitted">[];
  readonly tasks: readonly ViewedRecord[];
  readonly questions: readonly ViewedRecord[];
  readonly drafts: readonly ViewedRecord[];
  readonly coverage: {
    readonly worktrees: { readonly found: number; readonly read: number };
    readonly records: number;
    readonly unread: readonly Unread[];
    readonly history: "read" | "shallow" | "no-main";
  };
}

export class BaseNotFoundError extends Error {
  constructor(readonly base: string) {
    super(`--base ${JSON.stringify(base)} names no commit here.`);
  }
}

/** Runs `work` over `items`, a few at a time, keeping their order. */
async function pooled<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index] as T);
      }
    }),
  );
  return results;
}

export async function overviewWorktrees(request: {
  readonly git: WorktreeReadPort;
  /** The workspace root the command runs in. */
  readonly root: string;
  readonly base?: string;
}): Promise<WorktreeOverview> {
  const { git, root, base } = request;
  const { top, prefix } = await git.locate(root);
  const paths = DATA_DIRECTORIES.map((folder) => `${prefix}${folder}`);
  const under = (path: string) => path.slice(prefix.length);

  const mainRef = base ?? (await git.originHead(top));
  const main = mainRef === null ? null : await git.commitOf(top, mainRef);
  if (base !== undefined && main === null) throw new BaseNotFoundError(base);

  const listed = (await git.worktreeDetails(top)).filter((tree) => !tree.bare);
  // The worktree the command runs in comes first: among equal copies it is the
  // one named.
  const ordered = [
    ...listed.filter((tree) => tree.path === top),
    ...listed.filter((tree) => tree.path !== top),
  ];

  const unread: Unread[] = [];
  const read = async (tree: ListedWorktree) => {
    const source = {
      worktree: tree.path,
      branch: tree.branch,
      commit: tree.head,
    };
    try {
      // A worktree whose `.git` file is gone answers for the outer repository
      // from here; the folder itself would open fine.
      await stat(join(tree.path, ".git"));
    } catch {
      unread.push({
        worktree: tree.path,
        reason: "the folder can't be opened",
      });
      return undefined;
    }
    try {
      const hasNew = await stat(join(tree.path, paths[0] as string)).then(
        () => true,
        (error) => !isGone(error),
      );
      const hasOld = await stat(join(tree.path, paths[1] as string)).then(
        () => true,
        (error) => !isGone(error),
      );
      const beside = hasNew && hasOld ? `${paths[1] as string}/` : undefined;
      if (beside)
        unread.push({
          worktree: tree.path,
          file: paths[1] as string,
          reason: `${DATA_DIRECTORIES[0]} exists beside it and is read instead`,
        });
      const closed: string[] = [];
      for (const data of paths)
        for (const folder of Object.keys(FOLDERS))
          await access(
            join(tree.path, data, folder),
            constants.R_OK | constants.X_OK,
          ).catch((error) => {
            if (isGone(error)) return;
            closed.push(`${data}/${folder}/`);
            unread.push({
              worktree: tree.path,
              file: `${data}/${folder}`,
              reason: "can't be opened",
            });
          });
      const [index, changed] = await Promise.all([
        git.indexBlobs(tree.path, paths),
        git.dirtyPaths(tree.path, paths),
      ]);
      const blobs = new Map<string, { oid: string; uncommitted: boolean }>();
      for (const { path, oid } of index)
        blobs.set(path, {
          oid: closed.some((folder) => path.startsWith(folder))
            ? "unreadable"
            : oid,
          uncommitted: false,
        });
      const there: string[] = [];
      for (const path of changed) {
        blobs.delete(path);
        if (!recordKey(under(path))) continue;
        try {
          if (!(await stat(join(tree.path, path))).isFile()) continue;
          await access(join(tree.path, path), constants.R_OK);
          // One path per line is all `hash-object --stdin-paths` can take.
          if (path.includes("\n")) throw new Error("no line for Git");
          there.push(path);
        } catch (error) {
          // Deleted in this worktree, or named when its content is read.
          if (!isGone(error))
            blobs.set(path, { oid: "unreadable", uncommitted: true });
        }
      }
      const hashes = await git.hashFiles(tree.path, there);
      there.forEach((path, position) => {
        blobs.set(path, {
          oid: hashes[position] as string,
          uncommitted: true,
        });
      });
      if (beside)
        for (const path of blobs.keys())
          if (path.startsWith(beside)) blobs.delete(path);
      // An uncommitted record change, or a record folder that can't be read,
      // means this worktree no longer carries every record main holds, so it
      // can't stand in for a clean checkout.
      const recordDirty =
        closed.length > 0 ||
        changed.some((path) => recordKey(under(path)) !== undefined);
      return { source, blobs, recordDirty };
    } catch (error) {
      unread.push({ worktree: tree.path, reason: (error as Error).message });
      return undefined;
    }
  };
  const trees = (await pooled(ordered, read)).filter(
    (tree) => tree !== undefined,
  );

  /** Record, then content id, then every copy with that content. */
  const records = new Map<string, Map<string, Copy[]>>();
  let count = 0;
  for (const { source, blobs } of trees)
    for (const [path, { oid, uncommitted }] of blobs) {
      const key = recordKey(under(path));
      if (!key) continue;
      count++;
      const versions = records.get(key) ?? new Map<string, Copy[]>();
      records.set(key, versions);
      const version = versionOf(under(path), oid);
      const copies = versions.get(version) ?? [];
      versions.set(version, copies);
      copies.push({ from: { ...source, uncommitted }, path });
    }

  /** Record, then every version a commit holds, each with one path. One read
   * for each commit. */
  const held = new Map<string, Promise<Map<string, Map<string, string>>>>();
  const heldAt = (commit: string) => {
    const known =
      held.get(commit) ??
      git.treeBlobs(top, commit, paths).then((blobs) => {
        const found = new Map<string, Map<string, string>>();
        for (const { path, oid } of blobs) {
          const key = recordKey(under(path));
          if (!key) continue;
          const versions = found.get(key) ?? new Map<string, string>();
          versions.set(versionOf(under(path), oid), path);
          found.set(key, versions);
        }
        return found;
      });
    held.set(commit, known);
    return known;
  };

  // What main holds now, read once from Git for every purpose: it decides
  // what counts as older, and it is the source of main's own copies below.
  const now = new Map<string, Map<string, string>>();
  if (main !== null) {
    try {
      for (const [key, versions] of await heldAt(main)) now.set(key, versions);
    } catch (error) {
      unread.push({ worktree: null, reason: (error as Error).message });
    }
  }

  // OTSK-767: with no read worktree standing at main's commit, main itself is
  // one more source. Equal copies are one (a worktree is named); a version
  // whose content no worktree holds takes part like any other.
  const mainCheckedOut = trees.some(
    (tree) => tree.source.commit === main && !tree.recordDirty,
  );
  let mainTexts = new Map<string, string>();
  if (main !== null && !mainCheckedOut) {
    const fullRef = base === undefined ? mainRef : await git.refName(top, base);
    const wanted: { readonly spec: string; readonly path: string }[] = [];
    for (const [key, versions] of now)
      for (const [version, path] of versions) {
        count++;
        const known = records.get(key) ?? new Map<string, Copy[]>();
        records.set(key, known);
        if (known.has(version)) continue; // Equal copies are one.
        const copies: Copy[] = [];
        known.set(version, copies);
        copies.push({
          from: {
            worktree: null,
            branch: branchNameOf(fullRef),
            commit: main,
            uncommitted: false,
          },
          path,
        });
        wanted.push({ spec: `${main}:${path}`, path });
      }
    const texts = await git.blobTexts(
      top,
      wanted.map((item) => item.spec),
    );
    mainTexts = new Map(
      wanted.flatMap(({ spec, path }) => {
        const text = texts.get(spec);
        return text === undefined ? [] : [[path, text]];
      }),
    );
  }

  const past = new Set<string>();
  if (
    main !== null &&
    [...records].some(([key, versions]) => versions.size > 1 || !now.has(key))
  )
    for (const { path, oid } of await git.historyBlobs(top, main, paths)) {
      const key = recordKey(under(path));
      if (key) past.add(`${key} ${versionOf(under(path), oid)}`);
    }

  const bases = new Map<string, Promise<string | null>>();
  const baseOf = (head: string) => {
    const known =
      bases.get(head) ??
      git.mergeBase(top, head, main as string).catch(() => null);
    bases.set(head, known);
    return known;
  };

  /** The content ids that still count. */
  const counting = async (key: string, versions: Map<string, Copy[]>) => {
    const all = [...versions.keys()];
    if (main === null) return all;
    const current = now.get(key);
    const left = all.filter(
      (version) => current?.has(version) || !past.has(`${key} ${version}`),
    );
    // Main has a newer one that no worktree holds: show them all as today. If
    // main has removed the record, what is left of it is older too.
    if (left.length === 0) return current ? all : [];
    const [mine] = left.filter((version) => current?.has(version));
    if (left.length !== 2 || mine === undefined) return left;
    const other = left.find((version) => version !== mine) as string;
    for (const { from } of versions.get(other) as Copy[]) {
      const common = from.commit && (await baseOf(from.commit));
      if (!common) continue;
      // Main still holds what both started from: only the branch changed.
      if ((await heldAt(common).catch(() => undefined))?.get(key)?.has(mine))
        return [other];
    }
    return left;
  };

  const broken = new Set<string>();
  const content = async (kind: Kind, copies: readonly Copy[]) => {
    for (const { from, path } of copies) {
      const problems: RecordProblem[] = [];
      let reason = "can't be opened";
      try {
        let text: string | null;
        if (from.worktree === null) {
          text = mainTexts.get(path) ?? null;
          if (text === null) reason = "can't be read from Git";
        } else {
          text = await readFile(join(from.worktree, path), "utf8");
        }
        if (text !== null) {
          const value = readStoredRecord(
            { text },
            path,
            null,
            KINDS[kind],
            problems,
          );
          if (value !== undefined)
            return {
              from,
              record: {
                ...(cleanRecordForDisplay(value, kind) as object),
                path,
              },
            };
          reason = cleanAddresses(
            problems[0]
              ? `${problems[0].field === null ? "" : `field "${problems[0].field}" `}${problems[0].problem}`
              : "is broken",
          );
        }
      } catch {
        // Gone since it was listed, or not checked out.
      }
      const seen = `${from.worktree}\0${path}`;
      if (!broken.has(seen)) {
        broken.add(seen);
        unread.push({ worktree: from.worktree, file: path, reason });
      }
    }
    return undefined;
  };

  const viewed: Record<Kind, ViewedRecord[]> = {
    task: [],
    question: [],
    draft: [],
  };
  const keys = [...records.keys()].sort((left, right) =>
    compareTaskIds(
      left.slice(left.indexOf(" ") + 1),
      right.slice(right.indexOf(" ") + 1),
    ),
  );
  for (const key of keys) {
    const versions = records.get(key) as Map<string, Copy[]>;
    const kind = key.slice(0, key.indexOf(" ")) as Kind;
    const id = key.slice(key.indexOf(" ") + 1);
    // A copy that can't be read is reported and takes no part.
    const loaded = new Map<string, { from: CopySource; record: unknown }>();
    const readable = new Map<string, Copy[]>();
    // A record with such a copy is never "the same everywhere".
    let incomplete = false;
    for (const [oid, held] of versions) {
      const found = await content(kind, held);
      if (!found) {
        incomplete = true;
        continue;
      }
      loaded.set(oid, found);
      readable.set(oid, held);
    }
    const copies = (await counting(key, readable)).map(
      (oid) => loaded.get(oid) as { from: CopySource; record: unknown },
    );
    const [only] = copies;
    if (!only) continue;
    viewed[kind].push(
      copies.length === 1 && !incomplete
        ? { id, differs: false, ...only }
        : { id, differs: true, copies },
    );
  }

  return {
    worktrees: trees.map(({ source }) => source),
    tasks: viewed.task,
    questions: viewed.question,
    drafts: viewed.draft,
    coverage: {
      worktrees: { found: listed.length, read: trees.length },
      records: count,
      unread,
      history:
        main === null
          ? "no-main"
          : (await git.isShallow(top))
            ? "shallow"
            : "read",
    },
  };
}

/** The short name of a branch ref, without the remote; null otherwise. */
function branchNameOf(fullRef: string | null): string | null {
  if (fullRef === null) return null;
  if (fullRef.startsWith("refs/heads/")) return fullRef.slice(11);
  if (fullRef.startsWith("refs/remotes/")) {
    const rest = fullRef.slice(13);
    const remote = rest.indexOf("/");
    return remote >= 0 ? rest.slice(remote + 1) : null;
  }
  return null;
}

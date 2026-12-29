import { expect, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./helpers/spawn.ts";

/** OTSK-767: `overview --worktrees` shows the main branch too. */

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const HUMAN = ["--actor", "person-1", "--actor-kind", "human"] as const;
const WF1 = ".opum/tasks/tasks/WF-1.json";
const WF2 = ".opum/tasks/tasks/WF-2.json";

function git(cwd: string, ...args: string[]) {
  const result = runCommand(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd },
  );
  expect({ args, exitCode: result.exitCode }).toEqual({ args, exitCode: 0 });
  return result.stdout.trim();
}

function cli(cwd: string, ...args: string[]) {
  return runCommand([process.execPath, MAIN, ...args], { cwd });
}
const write = (cwd: string, ...args: string[]) =>
  expect(cli(cwd, ...args, ...HUMAN).exitCode).toBe(0);

function overview(cwd: string, base: string | null = "main") {
  const result = cli(
    cwd,
    "overview",
    "--worktrees",
    "--json",
    ...(base ? ["--base", base] : []),
  );
  expect(result.exitCode).toBe(0);
  return { ...JSON.parse(result.stdout).data, stderr: result.stderr };
}

/** A repository whose worktrees are all on other branches: `root` is checked
 * out on `side` (off main), `linked` adds a worktree from its HEAD, and
 * `mainSha` is the commit `main` names now. */
async function offMain(
  body: (
    root: string,
    linked: (name: string) => string,
    mainSha: () => string,
  ) => Promise<void>,
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "otsk767-")));
  const root = join(base, "main");
  try {
    git(base, "init", "-q", "-b", "main", "main");
    expect(cli(root, "init", "--task-id-prefix", "WF").exitCode).toBe(0);
    write(root, "task", "create", "first");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    git(root, "checkout", "-qb", "side");
    await body(
      root,
      (name) => {
        const path = join(base, name);
        git(root, "worktree", "add", "-q", "-b", name, path);
        return path;
      },
      () => git(root, "rev-parse", "main"),
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Commit on `main` while no worktree has it: a throwaway worktree. */
async function commitOnMain(
  root: string,
  work: (tree: string) => Promise<void>,
) {
  const tree = join(root, "..", `main-${Math.random().toString(36).slice(2)}`);
  git(root, "worktree", "add", "-q", tree, "main");
  try {
    await work(tree);
    git(tree, "add", "-A");
    git(tree, "commit", "-qm", "main change");
  } finally {
    git(root, "worktree", "remove", tree);
  }
}

const retitle = async (tree: string, title: string, file = WF1) => {
  const record = JSON.parse(await readFile(join(tree, file), "utf8"));
  await writeFile(
    join(tree, file),
    `${JSON.stringify({ ...record, title })}\n`,
  );
};

type Viewed = {
  id: string;
  differs: boolean;
  from?: {
    worktree: string | null;
    branch: string | null;
    commit: string;
    uncommitted: boolean;
  };
  record?: { title: string };
  copies?: { from: { worktree: string | null }; record: { title: string } }[];
};
const task = (data: { tasks: Viewed[] }, id = "WF-1") =>
  data.tasks.find((item) => item.id === id) as Viewed;

/** Every view without its `from`, copies in title order, for the as-if
 * comparison: which worktree git lists first is not a contract, the set is. */
const withoutFrom = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (key, item) => {
      if (key === "from") return undefined;
      if (key === "copies")
        return [...(item as { record: { title: string } }[])].sort((a, b) =>
          a.record.title < b.record.title ? -1 : 1,
        );
      return item;
    }),
  );

test("a record that exists only on main is read from Git, with worktree: null", () =>
  offMain(async (root, linked, mainSha) => {
    linked("feature");
    await commitOnMain(root, async (tree) => {
      write(tree, "task", "create", "second");
    });
    const data = overview(root);
    expect(task(data, "WF-2").from).toMatchObject({
      worktree: null,
      branch: "main",
      commit: mainSha(),
      uncommitted: false,
    });
    expect(task(data, "WF-2")).toMatchObject({
      differs: false,
      record: { title: "second" },
    });
    // Only real worktrees are in the answer; main's records still count.
    expect(data.worktrees).toHaveLength(2);
    expect(data.coverage.worktrees).toEqual({ found: 2, read: 2 });
    expect(data.coverage.records).toBe(4);
  }));

test("changed on main and in a worktree: both copies are shown", () =>
  offMain(async (root, linked) => {
    const tree = linked("feature");
    await commitOnMain(root, (mainTree) => retitle(mainTree, "main side"));
    await retitle(tree, "branch");
    const data = overview(root);
    expect(task(data).differs).toBe(true);
    expect(task(data).copies?.map((copy) => copy.record.title)).toEqual([
      "branch",
      "main side",
    ]);
    expect(task(data).copies?.map((copy) => copy.from.worktree)).toEqual([
      tree,
      null,
    ]);
  }));

test("changed only on main: the main copy wins", () =>
  offMain(async (root, linked, mainSha) => {
    linked("feature");
    await commitOnMain(root, (mainTree) => retitle(mainTree, "main side"));
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: false,
      record: { title: "main side" },
    });
    expect(task(data).from).toMatchObject({
      worktree: null,
      branch: "main",
      commit: mainSha(),
      uncommitted: false,
    });
  }));

test("changed only in the worktree: the worktree copy wins", () =>
  offMain(async (root, linked) => {
    const tree = linked("feature");
    await retitle(tree, "branch");
    git(root, "commit", "-qm", "side moves", "--allow-empty");
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: false,
      record: { title: "branch" },
    });
    expect(task(data).from).toMatchObject({
      worktree: tree,
      branch: "feature",
      uncommitted: true,
    });
  }));

test("equal copies: a worktree is named, not the main branch", () =>
  offMain(async (root, linked) => {
    git(root, "commit", "-qm", "side moves", "--allow-empty");
    linked("feature");
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: false,
      record: { title: "first" },
    });
    expect(task(data).from?.worktree).not.toBeNull();
    // The two worktrees and main's copy all count.
    expect(data.coverage.records).toBe(3);
  }));

test("main's newer version, broken, that nobody has checked out: the older copy stands as today (OTSK-767)", () =>
  offMain(async (root, linked) => {
    linked("feature");
    await commitOnMain(root, async (mainTree) => {
      await writeFile(join(mainTree, WF1), "{ not json\n");
      git(mainTree, "add", "-A");
    });
    const data = overview(root);
    expect(task(data)).toMatchObject({
      differs: true,
      copies: [{ record: { title: "first" } }],
    });
    expect(
      data.coverage.unread.map(
        (item: { worktree: string | null; file: string }) => [
          item.worktree,
          item.file,
        ],
      ),
    ).toEqual([[null, WF1]]);
  }));

test("a record on main that can't be read is reported with worktree: null", () =>
  offMain(async (root, linked) => {
    linked("feature");
    await commitOnMain(root, async (mainTree) => {
      await writeFile(join(mainTree, WF2), "{ not json\n");
      git(mainTree, "add", "-A");
    });
    const data = overview(root);
    expect(
      data.coverage.unread.map(
        (item: { worktree: string | null; file: string }) => [
          item.worktree,
          item.file,
        ],
      ),
    ).toEqual([[null, WF2]]);
    expect(data.stderr).toContain(`not read: main/${WF2}`);
    // It is never counted as equal, and not shown.
    expect(
      data.tasks.find((item: Viewed) => item.id === "WF-2"),
    ).toBeUndefined();
    expect(task(data)).toMatchObject({ differs: false });
  }));

test("--base with a plain commit names no branch; a ref names its short name", () =>
  offMain(async (root, linked, mainSha) => {
    linked("feature");
    await commitOnMain(root, async (tree) => {
      write(tree, "task", "create", "second");
    });
    const byCommit = overview(root, mainSha());
    expect(task(byCommit, "WF-2").from).toMatchObject({
      worktree: null,
      branch: null,
      commit: mainSha(),
      uncommitted: false,
    });
    for (const ref of ["main", "refs/heads/main"]) {
      const byRef = overview(root, ref);
      expect(task(byRef, "WF-2").from).toMatchObject({
        worktree: null,
        branch: "main",
        commit: mainSha(),
      });
    }
    // The default origin/HEAD names the branch without its remote too.
    git(root, "update-ref", "refs/remotes/origin/main", "main");
    git(
      root,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    const byHead = overview(root, null);
    expect(task(byHead, "WF-2").from).toMatchObject({
      worktree: null,
      branch: "main",
      commit: mainSha(),
      uncommitted: false,
    });
  }));

test("with main checked out in a worktree the answer keeps its old shape", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "otsk767-")));
  const root = join(base, "main");
  try {
    git(base, "init", "-q", "-b", "main", "main");
    expect(cli(root, "init", "--task-id-prefix", "WF").exitCode).toBe(0);
    write(root, "task", "create", "first");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    write(root, "task", "create", "second");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "second on main");
    const tree = join(base, "feature");
    git(root, "worktree", "add", "-q", "-b", "feature", tree);
    const data = overview(root);
    // Nothing is read from Git: the copy comes from the worktree itself.
    expect(task(data, "WF-2").from).toMatchObject({
      worktree: root,
      branch: "main",
      uncommitted: false,
    });
    expect(data.coverage.worktrees).toEqual({ found: 2, read: 2 });
    expect(data.coverage.records).toBe(4);
    expect(data.coverage.unread).toEqual([]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the four change cases answer as if main were checked out clean in a worktree", () =>
  offMain(async (root, linked, mainSha) => {
    git(root, "commit", "-qm", "side moves", "--allow-empty");
    const tree = linked("feature");
    const compare = async () => {
      const without = withoutFrom(await overview(root));
      const cleanTree = join(
        root,
        "..",
        `clean-${Math.random().toString(36).slice(2)}`,
      );
      git(root, "worktree", "add", "-q", "--detach", cleanTree, mainSha());
      try {
        const asIf = withoutFrom(await overview(root));
        expect(asIf.tasks).toEqual(without.tasks);
        expect(asIf.questions).toEqual(without.questions);
        expect(asIf.drafts).toEqual(without.drafts);
        expect(asIf.coverage.records).toBe(without.coverage.records);
      } finally {
        git(root, "worktree", "remove", cleanTree);
      }
    };
    await compare(); // equal: a worktree is named either way
    await retitle(tree, "branch");
    await compare(); // only the worktree changed: the worktree wins
    git(tree, "checkout", "-q", "--", ".");
    await commitOnMain(root, (mainTree) => retitle(mainTree, "main side"));
    await compare(); // only main changed: main wins
    await retitle(tree, "branch");
    await compare(); // both changed: both are shown
  }));

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

test("main's copies with letters beyond ASCII are read whole, and so are the ones after them", () =>
  offMain(async (root) => {
    await commitOnMain(root, async (tree) => {
      write(tree, "task", "create", "second");
      write(tree, "task", "create", "third");
      await retitle(tree, "Größe – 日本語 🙂");
    });
    const data = overview(root);
    expect(data.coverage.unread).toEqual([]);
    expect(
      ["WF-1", "WF-2", "WF-3"].map((id) => task(data, id).record?.title),
    ).toEqual(["Größe – 日本語 🙂", "second", "third"]);
  }));

test("main's own checkout with an uncommitted change stands for main: nothing removed there comes back", () =>
  offMain(async (root, linked) => {
    git(root, "checkout", "-q", "main");
    write(root, "draft", "create", "idea");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "idea");
    write(root, "draft", "promote", "D-1");
    const alone = overview(root);
    expect(alone.drafts).toEqual([]);
    expect(alone.coverage.records).toBe(2);

    const tree = linked("feature");
    await retitle(root, "in main's checkout");
    await retitle(tree, "in feature");
    expect(
      task(overview(root)).copies?.map((copy) => copy.record.title),
    ).toEqual(["in main's checkout", "in feature"]);
  }));

test.skipIf(process.platform === "win32")(
  "a partial clone fetches nothing and starts no program for it",
  () =>
    offMain(async (root) => {
      git(root, "config", "uploadpack.allowFilter", "true");
      const url = `file://${root}`;
      git(join(root, ".."), "clone", "-q", "--filter=blob:none", url, "clone");
      const clone = join(root, "..", "clone");
      await commitOnMain(root, (tree) => retitle(tree, "newer"));
      git(clone, "fetch", "-q");
      const ran = join(root, "..", "ran");
      const program = join(root, "..", "program.sh");
      await writeFile(
        program,
        `#!/bin/sh\necho ran > "${ran}"\nexec git-upload-pack "$@"\n`,
      );
      await chmod(program, 0o755);
      git(clone, "config", "remote.origin.uploadpack", program);
      const data = overview(clone, "origin/main");
      expect(await exists(ran)).toBe(false);
      expect(data.coverage.unread).toEqual([
        { worktree: null, file: WF1, reason: "can't be read from Git" },
      ]);
      expect(task(data).differs).toBe(true);
    }),
);

test.skipIf(process.platform === "win32")(
  "log.showSignature doesn't start the program for signatures",
  () =>
    offMain(async (root) => {
      const ran = join(root, "..", "ran");
      const program = join(root, "..", "sign.sh");
      await writeFile(
        program,
        `#!/bin/sh\necho ran >> "${ran}"\ncat > /dev/null\necho "[GNUPG:] SIG_CREATED " >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n"\n`,
      );
      await chmod(program, 0o755);
      git(root, "config", "gpg.program", program);
      git(root, "checkout", "-q", "main");
      await retitle(root, "signed");
      git(root, "commit", "-qaS", "-m", "signed");
      git(root, "checkout", "-q", "side");
      git(root, "config", "log.showSignature", "true");
      expect(await exists(ran)).toBe(true);
      await rm(ran);
      expect(task(overview(root)).record?.title).toBe("signed");
      expect(await exists(ran)).toBe(false);
    }),
);

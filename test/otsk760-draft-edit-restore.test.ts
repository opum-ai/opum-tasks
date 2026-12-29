import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  type DraftRepository,
  DraftService,
} from "../src/application/tasks/drafts.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-760: `draft edit` and `draft restore`, both with `--if-revision`, and
 * `revision` in `draft view --json`.
 */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;

async function withStore(
  body: (
    store: {
      run: (
        ...argv: string[]
      ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
      json: (...argv: string[]) => Promise<{
        kind: string;
        data: Record<string, unknown>;
      }>;
      put: (path: string, text: string) => Promise<void>;
      read: (path: string) => Promise<string>;
      has: (path: string) => Promise<boolean>;
    },
    root: string,
  ) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk760-"));
  const previous = process.env.OPUM_TASKS_TASK_STORE;
  process.env.OPUM_TASKS_TASK_STORE = root;
  const at = (path: string) => join(root, ".opum", "tasks", path);
  const run = (...argv: string[]) => runQuest(argv, false);
  try {
    await body(
      {
        run,
        json: async (...argv) => {
          const result = await run(...argv, "--json");
          expect({ exit: result.exitCode, stderr: result.stderr }).toEqual({
            exit: 0,
            stderr: "",
          });
          return JSON.parse(result.stdout);
        },
        put: async (path, text) => {
          await mkdir(dirname(at(path)), { recursive: true });
          await writeFile(at(path), text);
        },
        read: (path) => readFile(at(path), "utf8"),
        has: (path) =>
          stat(at(path)).then(
            () => true,
            () => false,
          ),
      },
      root,
    );
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
    else process.env.OPUM_TASKS_TASK_STORE = previous;
    await rm(root, { recursive: true, force: true });
  }
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

const IDEA = {
  id: "D-1",
  title: "An idea",
  description: "as written",
  labels: ["one", "two"],
  documentation: ["docs/a.md"],
  createdAt: "2026-01-01T00:00:00.000Z",
  source: { system: "backlog", reference: "d1", extraSource: "kept-source" },
  extraTop: "kept-top",
};

test("edit changes what was asked and keeps the rest, unknown fields included", async () => {
  await withStore(async ({ json, put, read }) => {
    await put("drafts/D-1.json", line(IDEA));

    const edited = await json(
      ...["draft", "edit", "D-1", "--title", "A better idea"],
      ...["--add-label", "three", "--add-label", "one"],
      ...["--remove-label", "two", "--doc", "docs/b.md", "--doc", "docs/c.md"],
      ...OPERATOR,
    );

    const expected = {
      ...IDEA,
      title: "A better idea",
      labels: ["one", "three"],
      documentation: ["docs/b.md", "docs/c.md"],
    };
    expect(edited.kind).toBe("draft.updated");
    expect(edited.data).toEqual(expected);
    expect(JSON.parse(await read("drafts/D-1.json"))).toEqual(expected);

    await json(
      ...["draft", "edit", "D-1", "--description", "rewritten", ...OPERATOR],
    );
    expect(JSON.parse(await read("drafts/D-1.json"))).toEqual({
      ...expected,
      description: "rewritten",
    });
  });
});

test("an archived idea is edited where it is", async () => {
  await withStore(async ({ json, put, read, has }) => {
    await put("archive/drafts/D-1.json", line(IDEA));
    await json("draft", "edit", "D-1", "--title", "Later", ...OPERATOR);
    expect(await has("drafts/D-1.json")).toBe(false);
    expect(JSON.parse(await read("archive/drafts/D-1.json")).title).toBe(
      "Later",
    );
  });
});

test("archive then restore gives the same bytes", async () => {
  await withStore(async ({ json, read, has }) => {
    await json(
      ...["draft", "create", "An idea", "--description", "d"],
      ...["--label", "l", "--doc", "docs/a.md", ...OPERATOR],
    );
    const before = await read("drafts/D-1.json");

    await json("draft", "archive", "D-1", ...OPERATOR);
    const restored = await json("draft", "restore", "D-1", ...OPERATOR);

    expect(restored.kind).toBe("draft.restored");
    expect(restored.data.id).toBe("D-1");
    expect(await read("drafts/D-1.json")).toBe(before);
    expect(await has("archive/drafts/D-1.json")).toBe(false);
  });
});

test("each refusal has its exit code and writes nothing", async () => {
  await withStore(async ({ run, put, read, has }) => {
    await put("drafts/D-1.json", line(IDEA));
    const cases: readonly [string, readonly string[], number, string][] = [
      ["not archived", ["restore", "D-1"], 6, "draft_not_archived"],
      ["nothing to change", ["edit", "D-1"], 2, "Nothing to change"],
      [
        "only a revision",
        ["edit", "D-1", "--if-revision", "x"],
        2,
        "Nothing to change",
      ],
      [
        "old revision, edit",
        ["edit", "D-1", "--title", "n", "--if-revision", "old"],
        5,
        "draft view <id>",
      ],
      [
        "old revision, restore",
        ["restore", "D-1", "--if-revision", "old"],
        5,
        "draft view <id>",
      ],
      [
        "label that isn't there",
        ["edit", "D-1", "--remove-label", "nine"],
        6,
        "nine",
      ],
      ["empty title", ["edit", "D-1", "--title", ""], 6, "Invalid draft"],
      ["no such idea", ["edit", "D-9", "--title", "n"], 3, "draft_not_found"],
      ["restore takes no title", ["restore", "D-1", "--title", "n"], 2, ""],
    ];
    for (const [name, argv, exit, says] of cases) {
      const result = await run("draft", ...argv, ...OPERATOR);
      expect({ name, exit: result.exitCode }).toEqual({ name, exit });
      expect(result.stderr).toContain(says);
    }
    for (const argv of [
      ["edit", "D-1", "--title", "n"],
      ["restore", "D-1"],
    ]) {
      const result = await run("draft", ...argv);
      expect({ argv, denied: result.stderr.includes("actor") }).toEqual({
        argv,
        denied: true,
      });
      expect(result.exitCode).not.toBe(0);
    }
    expect(await read("drafts/D-1.json")).toBe(line(IDEA));
    expect(await has("archive/drafts/D-1.json")).toBe(false);
  });
});

test("--if-revision takes what draft view shows, and only until the idea changes", async () => {
  await withStore(async ({ run, json, put }) => {
    await put("drafts/D-1.json", line(IDEA));
    const revision = async () =>
      (await json("draft", "view", "D-1")).data.revision as string;

    const first = await revision();
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    await json(
      ...["draft", "edit", "D-1", "--title", "n", "--if-revision", first],
      ...OPERATOR,
    );
    const stale = await run(
      ...["draft", "edit", "D-1", "--title", "m", "--if-revision", first],
      ...OPERATOR,
      "--json",
    );
    expect(stale.exitCode).toBe(5);

    const second = await revision();
    await json("draft", "archive", "D-1", ...OPERATOR);
    // Archiving moves the idea, so what was read before it no longer holds.
    const afterArchive = await run(
      ...["draft", "restore", "D-1", "--if-revision", second, ...OPERATOR],
    );
    expect(afterArchive.exitCode).toBe(5);
    await json(
      ...["draft", "restore", "D-1", "--if-revision", await revision()],
      ...OPERATOR,
    );
  });
});

// What a stop after the first file step of a restore leaves: the journal, the
// idea written to drafts/, and the archived copy not yet removed.
const putStoppedRestore = async (
  put: (path: string, text: string) => Promise<void>,
) => {
  await put("archive/drafts/D-1.json", line(IDEA));
  await put("drafts/D-1.json", line(IDEA));
  await put(
    "tasks/.lifecycle.journal.json",
    line({
      expectedRevision: "r",
      operationId: "stopped",
      ownedPaths: [],
      taskChanges: [],
      draftChanges: [
        { draftId: "D-1", location: "archive/drafts", remove: true },
        { draft: IDEA, location: "drafts" },
      ],
    }),
  );
};

test("a restore stopped between its two file steps is finished by the next command", async () => {
  await withStore(async ({ run, json, put, read, has }) => {
    await putStoppedRestore(put);
    // A read can't settle it.
    expect((await run("draft", "view", "D-1")).exitCode).not.toBe(0);

    await json("draft", "edit", "D-1", "--title", "After", ...OPERATOR);

    expect(await has("archive/drafts/D-1.json")).toBe(false);
    expect(await has("tasks/.lifecycle.journal.json")).toBe(false);
    expect(JSON.parse(await read("drafts/D-1.json")).title).toBe("After");
  });
});

test("a repeated restore finishes the interrupted one and says so", async () => {
  await withStore(async ({ json, put, has }) => {
    await putStoppedRestore(put);

    const restored = await json("draft", "restore", "D-1", ...OPERATOR);

    expect(restored.kind).toBe("draft.restored");
    expect(restored.data.id).toBe("D-1");
    expect(await has("drafts/D-1.json")).toBe(true);
    expect(await has("archive/drafts/D-1.json")).toBe(false);
    expect(await has("tasks/.lifecycle.journal.json")).toBe(false);
  });
});

test("a location field in the file is not shown in the reply to a write", async () => {
  await withStore(async ({ json, put }) => {
    await put("drafts/D-1.json", line({ ...IDEA, location: "from-the-file" }));
    const edited = await json(
      ...["draft", "edit", "D-1", "--title", "n", ...OPERATOR],
    );
    await json("draft", "archive", "D-1", ...OPERATOR);
    const restored = await json("draft", "restore", "D-1", ...OPERATOR);
    expect([edited.data.location, restored.data.location]).toEqual([
      undefined,
      undefined,
    ]);
  });
});

test("edit and restore save against the state they read", async () => {
  const sent: string[] = [];
  let reads = 0;
  const repository = {
    hasJournal: async () => false,
    readAll: async () => ({
      revision: `r${++reads}`,
      tasks: [],
      drafts: [{ draft: IDEA, location: "archive/drafts" }],
    }),
    writeLifecycle: async (request: { expectedRevision: string }) => {
      sent.push(request.expectedRevision);
      return { kind: "success" };
    },
  } as unknown as DraftRepository;
  const drafts = new DraftService(repository, ".opum/tasks");
  await drafts.edit("D-1", { title: "n" }, "op-1");
  expect([reads, sent]).toEqual([1, ["r1"]]);
  await drafts.restore("D-1", "op-2");
  expect([reads, sent]).toEqual([2, ["r1", "r2"]]);
});

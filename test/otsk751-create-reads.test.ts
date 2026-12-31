import { expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { RecordNewerError } from "../src/domain/records.ts";
import {
  createDraft,
  createTask,
  type TaskState,
} from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-751: a write looks at the stored files once more before it starts. A
 * record that is new in its folder has no file there, and the read of all
 * records under the same lock already says so. These tests count reads, never
 * time.
 */

const { mkdir, mkdtemp, readdir, readFile, rm, writeFile } = fsPromises;
const MANY = 40;
const OPERATION = { operationId: "op", ownedPaths: [] };

const task = (id: string) => createTask(id, { title: `Task ${id}` });
const newer = (id: string) => ({ ...task(id), schemaVersion: 2 });

/** Tells the reads of all records apart from every other read. */
class Watched extends LocalTaskRepository {
  reading = 0;
  protected override async snapshot(
    ...sink: Parameters<LocalTaskRepository["readAll"]>
  ) {
    this.reading += 1;
    try {
      return await super.snapshot(...sink);
    } finally {
      this.reading -= 1;
    }
  }
}

async function withStore(
  body: (store: {
    readonly root: string;
    readonly repository: Watched;
    put(path: string, value: unknown): Promise<void>;
    files(): Promise<Record<string, string>>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "otsk751-"));
  try {
    await body({
      root,
      repository: new Watched(join(root, "tasks")),
      put: async (path, value) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), `${JSON.stringify(value)}\n`);
      },
      files: async () => {
        const found: Record<string, string> = {};
        for (const entry of await readdir(root, {
          recursive: true,
          withFileTypes: true,
        }))
          if (entry.isFile()) {
            const path = join(entry.parentPath, entry.name);
            found[path] = await readFile(path, "utf8");
          }
        return found;
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The record files read while `run` runs, by name: inside a read of all
 * records, and outside of one. */
async function readsOf(repository: Watched, run: () => Promise<unknown>) {
  const inside: string[] = [];
  const outside: string[] = [];
  const spy = spyOn(fsPromises, "readFile").mockImplementation(((
    ...args: Parameters<typeof readFile>
  ) => {
    const name = basename(String(args[0]));
    if (!name.startsWith("."))
      (repository.reading > 0 ? inside : outside).push(name);
    return readFile(...args);
  }) as typeof readFile);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return { inside, outside };
}

const create = (repository: LocalTaskRepository, record: TaskState) =>
  repository.readAll().then(({ revision }) =>
    repository.write({
      ...OPERATION,
      task: record,
      expectedRevision: revision,
    }),
  );

const complete = (repository: LocalTaskRepository, id: string) =>
  repository.readAll().then(({ revision }) =>
    repository.writeLifecycle({
      ...OPERATION,
      expectedRevision: revision,
      taskChanges: [
        { task: task(id), location: "completed" },
        { taskId: id, location: "tasks", remove: true },
      ],
      draftChanges: [],
    }),
  );

test("creating a task among many reads no other task file outside the reads of all records", async () => {
  await withStore(async ({ repository, put }) => {
    for (let index = 1; index <= MANY; index += 1)
      await put(`tasks/T-${index}.json`, task(`T-${index}`));
    const { inside, outside } = await readsOf(repository, async () => {
      expect((await create(repository, task("T-99"))).kind).toBe("success");
    });
    // The counter works: before the lock, under it, and after the write.
    expect(inside.filter((name) => name === "T-1.json")).toHaveLength(3);
    // The exact path is still tried; no other file is.
    expect(new Set(outside)).toEqual(new Set(["T-99.json"]));
  });
});

test("a move between folders reads no other task file, though its id is known in the old folder", async () => {
  await withStore(async ({ repository, put }) => {
    await put("tasks/T-1.json", task("T-1"));
    for (let index = 2; index <= MANY; index += 1)
      await put(`completed/T-${index}.json`, task(`T-${index}`));
    const { inside, outside } = await readsOf(repository, async () => {
      expect((await complete(repository, "T-1")).kind).toBe("success");
    });
    expect(inside.filter((name) => name === "T-2.json")).toHaveLength(3);
    expect(new Set(outside)).toEqual(new Set(["T-1.json"]));
  });
});

test("a new draft reads no other draft file", async () => {
  await withStore(async ({ repository, put }) => {
    for (let index = 1; index <= MANY; index += 1)
      await put(
        `drafts/D-${index}.json`,
        createDraft(`D-${index}`, { title: "Draft" }),
      );
    const { inside, outside } = await readsOf(repository, async () => {
      const { revision } = await repository.readAll();
      const written = await repository.writeLifecycle({
        ...OPERATION,
        expectedRevision: revision,
        taskChanges: [],
        draftChanges: [
          {
            draft: createDraft("D-99", { title: "Draft" }),
            location: "drafts",
          },
        ],
      });
      expect(written.kind).toBe("success");
    });
    expect(inside.filter((name) => name === "D-1.json")).toHaveLength(3);
    expect(new Set(outside)).toEqual(new Set(["D-99.json"]));
  });
});

test("a newer task in a file of another name is refused by a create, and nothing is written", async () => {
  await withStore(async ({ repository, put, files }) => {
    await put("tasks/T-1.json", task("T-1"));
    await put("tasks/other.json", newer("T-2"));
    const before = await files();
    const { outside } = await readsOf(repository, async () => {
      await expect(create(repository, task("T-2"))).rejects.toBeInstanceOf(
        RecordNewerError,
      );
    });
    // The search ran, and the counter above sees it when it does.
    expect(outside).toContain("T-1.json");
    expect(await files()).toEqual(before);
  });
});

test("a newer record in a file of another name is refused by a move, in every folder, and nothing is written", async () => {
  for (const location of ["tasks", "completed", "archive/tasks"] as const)
    await withStore(async ({ repository, put, files }) => {
      await put(`${location}/other.json`, newer("T-2"));
      const before = await files();
      const to = location === "completed" ? "tasks" : "completed";
      const { revision } = await repository.readAll();
      await expect(
        repository.writeLifecycle({
          ...OPERATION,
          expectedRevision: revision,
          taskChanges: [
            { task: task("T-2"), location: to },
            { taskId: "T-2", location, remove: true },
          ],
          draftChanges: [],
        }),
      ).rejects.toBeInstanceOf(RecordNewerError);
      expect(await files()).toEqual(before);
    });
  for (const location of ["drafts", "archive/drafts"] as const)
    await withStore(async ({ repository, put, files }) => {
      await put(`${location}/other.json`, {
        ...createDraft("D-2", { title: "Draft" }),
        schemaVersion: 2,
      });
      const before = await files();
      const { revision } = await repository.readAll();
      await expect(
        repository.writeLifecycle({
          ...OPERATION,
          expectedRevision: revision,
          taskChanges: [{ task: task("T-3"), location: "tasks" }],
          draftChanges: [{ draftId: "D-2", location, remove: true }],
        }),
      ).rejects.toBeInstanceOf(RecordNewerError);
      expect(await files()).toEqual(before);
    });
});

test("a newer task that appears at the exact path after the read under the lock is refused", async () => {
  await withStore(async ({ root, repository, put, files }) => {
    await put("tasks/T-1.json", task("T-1"));
    const { revision } = await repository.readAll();
    let before: Record<string, string> = {};
    const readAll = repository.readAll.bind(repository);
    repository.readAll = async () => {
      const current = await readAll();
      await put("tasks/T-2.json", newer("T-2"));
      before = await files();
      return current;
    };
    await expect(
      repository.write({
        ...OPERATION,
        task: task("T-2"),
        expectedRevision: revision,
      }),
    ).rejects.toBeInstanceOf(RecordNewerError);
    expect(Object.keys(before)).toContain(join(root, "tasks", "T-2.json"));
    expect(await files()).toEqual(before);
  });
});

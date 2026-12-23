import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPlanningRepository } from "../src/adapters/planning/local-planning-repository.ts";
import { BacklogImportService } from "../src/application/migration/backlog-public.ts";
import { LocalTaskRepository } from "../src/application/tasks/local-task-repository.ts";
import { TaskService } from "../src/application/tasks/tasks.ts";
import { createTask } from "../src/domain/tasks/tasks.ts";
import { WriteLockHeldError } from "../src/ports/write-lock.ts";

/**
 * OTSK-714: what a killed command leaves behind (lock folder, journals) costs
 * no data once the lock folder is removed as the hint says.
 */

const REPOSITORY = new URL(
  "../src/application/tasks/local-task-repository.ts",
  import.meta.url,
).pathname;
const SERVICE = new URL("../src/application/tasks/tasks.ts", import.meta.url)
  .pathname;
const POSIX = process.platform !== "win32";

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "otsk714-killed-"));
  const directory = join(root, ".quest", "tasks");
  await mkdir(directory, { recursive: true });
  const repository = new LocalTaskRepository(directory);
  return {
    root,
    directory,
    repository,
    service: new TaskService(repository),
    lock: join(directory, ".write.lock"),
    journal: join(directory, ".lifecycle.journal.json"),
    batchJournal: join(directory, ".batch.journal.jsonl"),
  };
}

/** Runs `complete T-1` and SIGKILLs it right after its journal is written. */
function killedComplete(directory: string): void {
  const program = `
    const { LocalTaskRepository } = await import(${JSON.stringify(REPOSITORY)});
    const { TaskService } = await import(${JSON.stringify(SERVICE)});
    LocalTaskRepository.prototype.applyLifecycle = async () => {
      process.kill(process.pid, "SIGKILL");
      await new Promise(() => {});
    };
    const repository = new LocalTaskRepository(${JSON.stringify(directory)});
    await new TaskService(repository).complete("T-1", "killed");
  `;
  const victim = Bun.spawnSync([process.execPath, "--eval", program], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(victim.signalCode, victim.stderr.toString()).toBe("SIGKILL");
}

async function title(service: TaskService): Promise<string> {
  return (await service.view("T-1")).title;
}

test.skipIf(!POSIX)(
  "SIGKILL after the lifecycle journal, lock removed: a later edit survives the next complete",
  async () => {
    const w = await workspace();
    try {
      await w.service.create(
        "T-1",
        { title: "before", status: "In Progress" },
        "create",
      );
      killedComplete(w.directory);
      expect(existsSync(w.journal)).toBe(true);
      await rm(w.lock, { recursive: true, force: true });

      // The first edit may meet the replayed move as a revision conflict.
      let edited = await w.service.edit("T-1", { title: "edited" }, "edit-1");
      if (edited.kind !== "success")
        edited = await w.service.edit("T-1", { title: "edited" }, "edit-2");
      expect(edited.kind).toBe("success");
      await w.service.complete("T-1", "again").catch(() => undefined);
      expect(await title(w.service)).toBe("edited");
      expect(existsSync(w.journal)).toBe(false);
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!POSIX)(
  "a journal older than the record on disk is never replayed over it",
  async () => {
    for (const release of ["with base", "from 0.15.1"]) {
      const w = await workspace();
      try {
        await w.service.create(
          "T-1",
          { title: "before", status: "In Progress" },
          "create",
        );
        killedComplete(w.directory);
        await rm(w.lock, { recursive: true, force: true });
        if (release === "from 0.15.1") {
          const journal = JSON.parse(await readFile(w.journal, "utf8"));
          delete journal.base;
          await writeFile(w.journal, JSON.stringify(journal));
        }
        // A writer that did not settle the journal, as 0.15.1's edit.
        const path = join(w.directory, "T-1.json");
        const task = JSON.parse(await readFile(path, "utf8"));
        const later = new Date(Date.now() + 1_000).toISOString();
        await writeFile(
          path,
          `${JSON.stringify({ ...task, title: "newer", updatedAt: later })}\n`,
        );
        await w.service.create("T-2", { title: "other" }, "create-2");
        expect(await title(w.service), release).toBe("newer");
        expect(existsSync(w.journal), release).toBe(false);
      } finally {
        await rm(w.root, { recursive: true, force: true });
      }
    }
  },
  30_000,
);

test("a journal that only removes a record drops the removal once the record changed", async () => {
  const w = await workspace();
  try {
    await w.service.create("T-1", { title: "before" }, "create");
    const path = join(w.directory, "T-1.json");
    const old = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
      w.journal,
      JSON.stringify({
        expectedRevision: (await w.repository.readAll()).revision,
        operationId: "rollback",
        ownedPaths: [],
        taskChanges: [{ taskId: "T-1", location: "tasks", remove: true }],
        draftChanges: [],
        base: { "tasks/T-1.json": hash(old) },
      }),
    );
    await writeFile(path, `${JSON.stringify({ ...old, title: "newer" })}\n`);
    await w.service.create("T-2", { title: "other" }, "create-2");
    expect(await title(w.service)).toBe("newer");
  } finally {
    await rm(w.root, { recursive: true, force: true });
  }
});

const header = (pid: number, at: Date) =>
  `${JSON.stringify({ schemaVersion: 1, sessionId: `s-${pid}`, pid, at: at.toISOString() })}\n`;

for (const [name, journal] of [
  [
    "an old journal of a dead process",
    () => header(999_999_999, new Date(Date.now() - 60_000)),
  ],
  [
    "a dead first header before a live last one",
    () => header(999_999_999, new Date()) + header(process.ppid, new Date()),
  ],
] as const) {
  test(`edit-batch never removes a live lock because of ${name}`, async () => {
    const w = await workspace();
    try {
      await w.service.create("T-1", { title: "one" }, "create");
      const revision = (await w.repository.readAll()).revision;
      await mkdir(w.lock);
      const created = new Date(Date.now() - 1_000);
      await utimes(w.lock, created, created);
      await writeFile(w.batchJournal, journal());
      await expect(
        w.repository.beginTaskBatch(revision),
      ).rejects.toBeInstanceOf(WriteLockHeldError);
      expect(existsSync(w.lock)).toBe(true);
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });
}

const DIGEST = "d".repeat(64);

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** An applied import of T-1..T-3, all linked to one milestone. */
async function appliedImport(w: Awaited<ReturnType<typeof workspace>>) {
  const planning = new LocalPlanningRepository(w.root);
  const repository = new LocalTaskRepository(w.directory, planning);
  const tasks = ["T-1", "T-2", "T-3"].map((id) =>
    createTask(id, { title: id }),
  );
  for (const task of tasks) await repository.writeActiveRecord(task);
  const snapshot = await planning.read();
  await planning.write({
    expectedRevision: snapshot.revision,
    operationId: "seed",
    decisions: [],
    milestones: [
      {
        id: "M-1" as never,
        title: "m",
        status: "open",
        taskIds: ["T-1", "T-2", "T-3"] as never,
      },
    ],
  });
  const receipt = join(
    w.root,
    ".quest",
    "migrations",
    "backlog",
    `${DIGEST}.json`,
  );
  await mkdir(join(receipt, ".."), { recursive: true });
  await writeFile(
    receipt,
    JSON.stringify({
      digest: DIGEST,
      state: "applied",
      mappings: tasks.map((task) => ({ targetIdentifier: task.id })),
      survivors: [],
      taskFingerprints: Object.fromEntries(
        tasks.map((task) => [task.id, hash(JSON.parse(JSON.stringify(task)))]),
      ),
    }),
  );
  const service = new BacklogImportService(
    w.root,
    {} as never,
    repository,
    planning,
  );
  const linked = async () => (await planning.read()).milestones[0]?.taskIds;
  return { planning, repository, service, linked };
}

test("backlog rollback settles the journal of a killed rollback before it reads", async () => {
  const w = await workspace();
  try {
    const { repository, service, linked } = await appliedImport(w);
    const first = JSON.parse(
      await readFile(join(w.directory, "T-1.json"), "utf8"),
    );
    await writeFile(
      w.journal,
      JSON.stringify({
        expectedRevision: (await repository.readAll()).revision,
        operationId: "rollback",
        ownedPaths: [],
        taskChanges: [{ taskId: "T-1", location: "tasks", remove: true }],
        draftChanges: [],
        base: { "tasks/T-1.json": hash(first) },
      }),
    );
    const rolled = await service.rollback(DIGEST);
    expect(rolled.state).toBe("rolled-back");
    expect(rolled.survivors).toEqual([]);
    expect(await linked()).toEqual([]);
  } finally {
    await rm(w.root, { recursive: true, force: true });
  }
});

test("backlog rollback asks for both locks first, and a repeated run also unlinks tasks already gone", async () => {
  const w = await workspace();
  try {
    const { planning, repository, service, linked } = await appliedImport(w);
    // T-3 is already gone, as after a run that stopped, but still linked.
    await rm(join(w.directory, "T-3.json"));
    const digest = DIGEST;

    for (const lock of [w.lock, join(w.root, ".quest", "planning.json.lock")]) {
      await mkdir(lock);
      const error = await service.rollback(digest).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WriteLockHeldError);
      expect((error as Error).message).toContain("Nothing was changed");
      expect((await repository.readAll()).tasks).toHaveLength(2);
      expect((await service.status(digest)).state).toBe("applied");
      await rm(lock, { recursive: true, force: true });
    }

    // A planning lock taken after the run began: it says what it did.
    const write = planning.write.bind(planning);
    planning.write = async (request) => {
      planning.write = write;
      await mkdir(join(w.root, ".quest", "planning.json.lock"));
      return write(request);
    };
    const stopped = await service.rollback(digest).catch((e: unknown) => e);
    expect(stopped).toBeInstanceOf(WriteLockHeldError);
    expect((stopped as Error).message).toContain("it removed T-1, T-2");
    expect((stopped as Error).message).not.toContain("Nothing was changed");
    expect((await service.status(digest)).state).toBe("applied");
    await rm(join(w.root, ".quest", "planning.json.lock"), {
      recursive: true,
    });

    expect((await service.rollback(digest)).state).toBe("rolled-back");
    expect(await linked()).toEqual([]);
  } finally {
    await rm(w.root, { recursive: true, force: true });
  }
}, 30_000);

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./helpers/spawn.ts";
const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const ACTOR = "--actor person-1 --actor-kind human";
const BASE = "T-10 T-2 T-1";
function cli(root: string, args: readonly string[]) {
  const r = runCommand([process.execPath, MAIN, ...args, "--json"], {
    cwd: root,
  });
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
  return JSON.parse(r.stdout).data;
}
const run = (root: string, line: string) => cli(root, line.split(" "));
const ms = (root: string, line: string) =>
  run(root, `milestone ${line} ${ACTOR}`);
async function inTemp(work: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mo-"));
  try {
    await Bun.spawn(["git", "init", "-q"], { cwd: root }).exited;
    const init = runCommand([process.execPath, MAIN, "init"], { cwd: root });
    if (init.exitCode !== 0) throw new Error(init.stderr);
    await work(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function withMilestone(work: (root: string) => Promise<void>) {
  await inTemp(async (root) => {
    ms(root, "create Plan --id M-1 --task T-10 --task T-2 --task T-1");
    await work(root);
  });
}
async function expectOrder(root: string, expected: string, id = "M-1") {
  expect(cli(root, ["milestone", "view", id]).taskIds.join(" ")).toBe(expected);
  const file = JSON.parse(
    await readFile(join(root, ".opum", "tasks", "planning.json"), "utf8"),
  );
  expect(
    file.milestones.find((m: { id: string }) => m.id === id)?.taskIds.join(" "),
  ).toBe(expected);
}
const writes: [string, string, string][] = [
  ["title change", "edit M-1 --title Renamed", BASE],
  ["description", "edit M-1 --description Words", BASE],
  ["status", "edit M-1 --status closed", BASE],
  ["--add-task one", "edit M-1 --add-task T-3", `${BASE} T-3`],
  [
    "--add-task several",
    "edit M-1 --add-task T-5 --add-task T-4",
    `${BASE} T-5 T-4`,
  ],
  ["--add-task already in", "edit M-1 --add-task T-2", BASE],
  ["--remove-task", "edit M-1 --remove-task T-2", "T-10 T-1"],
  [
    "--replace-task",
    "edit M-1 --replace-task T-5 --replace-task T-3 --replace-task T-1",
    "T-5 T-3 T-1",
  ],
  ["archive", "archive M-1", BASE],
];
for (const [name, line, expected] of writes)
  test(`milestone ${name} keeps the order (OTSK-777)`, async () => {
    await withMilestone(async (root) => {
      ms(root, line);
      await expectOrder(root, expected);
    });
  }, 60_000);
test("create, view, list and board keep the order; columns stay by id (OTSK-777)", async () => {
  await inTemp(async (root) => {
    const order = ["T-10", "T-3", "T-2", "T-1"];
    for (const id of order) run(root, `task create ${id} --id ${id} ${ACTOR}`);
    const tasks = order.map((id) => `--task ${id}`).join(" ");
    ms(root, `create Plan --id M-1 ${tasks}`);
    await expectOrder(root, order.join(" "));
    const list = cli(root, ["milestone", "list"]) as {
      id: string;
      taskIds: string[];
    }[];
    expect(list.find((m) => m.id === "M-1")?.taskIds.join(" ")).toBe(
      order.join(" "),
    );
    const board = cli(root, ["board"]) as {
      columns: { status: string; taskIds: string[] }[];
      milestones: { id: string; taskIds: string[] }[];
    };
    expect(board.milestones[0]?.taskIds.join(" ")).toBe(order.join(" "));
    expect(board.columns).toEqual([
      { status: "To Do", taskIds: ["T-1", "T-2", "T-3", "T-10"] },
    ]);
  });
}, 60_000);
async function importBacklog(
  root: string,
  ids: readonly string[],
  milestone: string,
) {
  const source = await mkdtemp(join(tmpdir(), "mo-source-"));
  try {
    const dir = join(source, "backlog", "tasks");
    await mkdir(dir, { recursive: true });
    for (const id of ids)
      await writeFile(
        join(dir, `${id}.md`),
        `---\nid: ${id}\ntitle: ${id}\nstatus: To Do\nmilestone: ${milestone}\n---\n\nSource.\n`,
      );
    const flags = "--preserve-source-ids --source-family SRC";
    const preview = run(
      root,
      `migration backlog preview --source ${source} ${flags}`,
    );
    run(
      root,
      `migration backlog apply --source ${source} --digest ${preview.digest} ${flags} ${ACTOR}`,
    );
    return preview.digest as string;
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}
test("Backlog import keeps an existing order and orders a new one by id (OTSK-777)", async () => {
  await inTemp(async (root) => {
    ms(root, "create Release --id M-1");
    for (const id of ["T-30", "T-4"])
      run(root, `task create ${id} --id ${id} --milestone M-1 ${ACTOR}`);
    ms(root, "edit M-1 --replace-task T-30 --replace-task T-4");
    await importBacklog(root, ["SRC-10", "SRC-2"], "Release");
    await expectOrder(root, "T-30 T-4 SRC-2 SRC-10");
  });
  await inTemp(async (root) => {
    await importBacklog(root, ["SRC-10", "SRC-2"], "Release");
    expect(cli(root, ["milestone", "view", "M-1"]).title).toBe("Release");
    await expectOrder(root, "SRC-2 SRC-10");
  });
}, 60_000);
async function withEnteredOrder(work: (root: string) => Promise<void>) {
  await inTemp(async (root) => {
    ms(root, "create Plan --id M-1");
    for (const id of ["T-10", "T-3", "T-2", "T-1"])
      run(root, `task create ${id} --id ${id} --milestone M-1 ${ACTOR}`);
    await work(root);
  });
}
test("task create --milestone puts a new task at the end (OTSK-777)", async () => {
  await withEnteredOrder(async (root) => {
    run(root, `task create Added --id T-9 --milestone M-1 ${ACTOR}`);
    await expectOrder(root, "T-10 T-3 T-2 T-1 T-9");
  });
}, 60_000);
test("task edit --milestone puts a task without a milestone at the end (OTSK-777)", async () => {
  await withEnteredOrder(async (root) => {
    run(root, `task create Loose --id T-9 ${ACTOR}`);
    run(root, `task edit T-9 --milestone M-1 ${ACTOR}`);
    await expectOrder(root, "T-10 T-3 T-2 T-1 T-9");
  });
}, 60_000);
test("task edit --milestone moving a task keeps both lists' entered order (OTSK-777)", async () => {
  await withEnteredOrder(async (root) => {
    ms(root, "create Other --id M-2");
    for (const id of ["T-20", "T-5"])
      run(root, `task create ${id} --id ${id} --milestone M-2 ${ACTOR}`);
    run(root, `task edit T-3 --milestone M-2 ${ACTOR}`);
    await expectOrder(root, "T-10 T-2 T-1");
    await expectOrder(root, "T-20 T-5 T-3", "M-2");
  });
}, 60_000);
test("task edit --clear-milestone leaves the rest in entered order (OTSK-777)", async () => {
  await withEnteredOrder(async (root) => {
    const cleared = run(root, `task edit T-2 --clear-milestone ${ACTOR}`);
    expect(cleared.milestoneId).toBeUndefined();
    await expectOrder(root, "T-10 T-3 T-1");
  });
}, 60_000);
test("Backlog rollback keeps a hand-made milestone order (OTSK-777)", async () => {
  await inTemp(async (root) => {
    const digest = await importBacklog(
      root,
      ["SRC-10", "SRC-2", "SRC-4"],
      "Release",
    );
    await expectOrder(root, "SRC-2 SRC-4 SRC-10");
    const path = join(root, ".opum", "tasks", "planning.json");
    const file = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
      path,
      `${JSON.stringify(
        {
          ...file,
          milestones: file.milestones.map((m: { id: string }) =>
            m.id === "M-1"
              ? { ...m, taskIds: ["SRC-10", "SRC-2", "SRC-4"] }
              : m,
          ),
        },
        null,
        2,
      )}\n`,
    );
    run(root, `task edit SRC-10 --title Kept ${ACTOR}`);
    run(root, `task edit SRC-4 --title Kept ${ACTOR}`);
    run(root, `migration backlog rollback --digest ${digest} ${ACTOR}`);
    await expectOrder(root, "SRC-10 SRC-4");
  });
}, 60_000);

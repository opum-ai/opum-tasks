import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-747: records in `work/`, `epics/` and `unlocks/` are not read by this
 * version. `migrate` and the Backlog.md import must still keep them as they are.
 */

setDefaultTimeout(60_000);

const FOLDERS = ["work", "epics", "unlocks"];
const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
afterEach(async () => {
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function write(root: string, path: string, text: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

/** One record per folder, and one a level further down. */
async function writeRecords(root: string, data: string) {
  for (const folder of FOLDERS)
    for (const name of [`${folder}-1.json`, `deeper/${folder}-2.json`])
      await write(
        root,
        `${data}/${folder}/${name}`,
        `{"schemaVersion":1,"id":"${name}","title":"keeps .quest/ in a title"}\n`,
      );
}

/** Every file outside `.git`, by its path, with its bytes. */
async function tree(root: string, below = ""): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const entries = await readdir(join(root, below), { withFileTypes: true });
  for (const entry of entries) {
    const path = below ? `${below}/${entry.name}` : entry.name;
    if (path === ".git") continue;
    if (entry.isDirectory())
      for (const [name, text] of await tree(root, path)) files.set(name, text);
    else files.set(path, await readFile(join(root, path), "base64"));
  }
  return files;
}

const inFolders = (files: Map<string, string>) =>
  [...files]
    .filter(([path]) => FOLDERS.some((name) => path.includes(`/${name}/`)))
    .sort();

function git(root: string, ...args: string[]) {
  const result = spawnSync(
    "git",
    ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { encoding: "utf8" },
  );
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

async function repository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk747-")));
  roots.push(root);
  process.env.OPUM_TASKS_TASK_STORE = root;
  git(root, "init", "-q");
  return root;
}

function commit(root: string) {
  git(root, "add", "-A");
  git(root, "commit", "-qm", "records");
}

const run = (...argv: string[]) => runQuest([...argv, "--json"], false, false);

// Where the folders are: inside the data folder, or beside it under `.opum/`.
for (const [where, data, renamed] of [
  ["inside .quest/", ".quest", 7],
  ["under .opum/", ".opum", 1],
] as const)
  test(`migrate keeps committed work, epics and unlocks records ${where} byte for byte`, async () => {
    const root = await repository();
    await write(root, ".quest/workspace.toml", "schemaVersion = 1\n");
    await writeRecords(root, data);
    commit(root);
    const before = await tree(root);
    expect(inFolders(before)).toHaveLength(6);

    expect((await run("migrate")).exitCode).toBe(0);
    const after = await tree(root);
    expect([...after].sort()).toEqual(
      [...before]
        .map(([path, text]): [string, string] => [
          path.replace(/^\.quest\//u, ".opum/tasks/"),
          text,
        ])
        .sort(),
    );
    const moved = git(root, "diff", "--cached", "--name-status", "-M").split(
      "\n",
    );
    expect(moved.filter((line) => line.startsWith("R100\t"))).toHaveLength(
      renamed,
    );

    commit(root);
    expect((await run("migrate")).exitCode).toBe(0);
    expect(await tree(root)).toEqual(after);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

for (const [state, legacy, exitCode] of [
  ["already moved", false, 0],
  ["moved, with .quest/ back beside them", true, 5],
] as const)
  test(`migrate changes nothing where the folders are ${state}`, async () => {
    const root = await repository();
    await write(root, ".opum/tasks/workspace.toml", "schemaVersion = 1\n");
    await writeRecords(root, ".opum/tasks");
    if (legacy)
      await write(root, ".quest/workspace.toml", "schemaVersion = 1\n");
    commit(root);
    const before = await tree(root);
    expect(inFolders(before)).toHaveLength(6);

    for (const _ of [1, 2])
      expect((await run("migrate")).exitCode).toBe(exitCode);
    expect(await tree(root)).toEqual(before);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

for (const data of [".opum/tasks", ".opum"])
  test(`the Backlog.md import leaves work, epics and unlocks records in ${data}/ alone`, async () => {
    const root = await repository();
    const actor = ["--actor", "operator", "--actor-kind", "human"];
    await write(root, ".opum/tasks/workspace.toml", "schemaVersion = 1\n");
    await writeRecords(root, data);
    const source = join(root, "source");
    await write(
      source,
      "backlog/tasks/task-1.md",
      "---\nid: TASK-1\ntitle: imported\nstatus: To Do\nmilestone: M\n---\n\nText.\n",
    );
    commit(root);
    const before = await tree(root);
    expect(inFolders(before)).toHaveLength(6);

    const preview = await run(
      ...["migration", "backlog", "preview", "--source", source],
    );
    expect(preview.exitCode).toBe(0);
    const apply = [
      ...["migration", "backlog", "apply", "--source", source],
      ...["--digest", JSON.parse(preview.stdout).data.digest, ...actor],
    ];
    expect((await run(...apply)).exitCode).toBe(0);
    const after = await tree(root);
    // The import did write a task, and none of it into these folders.
    expect(
      [...after.keys()].filter((path) => !before.has(path)).join("\n"),
    ).toContain(".opum/tasks/tasks/");
    expect(inFolders(after)).toEqual(inFolders(before));

    expect((await run(...apply)).exitCode).toBe(0);
    expect(await tree(root)).toEqual(after);
  });

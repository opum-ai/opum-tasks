import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { quietBrokenPipe } from "../src/cli/broken-pipe.ts";

/** OTSK-747: a reader that stops early gets no error text. */

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
let id = "";

/** The shell lines around the CLI, which is `"$@"`: each is a real pipe whose
 * reader leaves early. The shell exits with the CLI's own status. */
const SHELL = {
  whole: '"$@"',
  stdout: '"$@" | head -c 1; exit ${PIPESTATUS[0]}',
  stderr: '"$@" 2>&1 >/dev/null | true; exit ${PIPESTATUS[0]}',
};

function run(
  argv: string[],
  reader: keyof typeof SHELL = "whole",
  store = "OPUM_TASKS_TASK_STORE",
) {
  const result = Bun.spawnSync(
    [
      Bun.which("bash") ?? "bash",
      "-c",
      SHELL[reader],
      "bash",
      process.execPath,
      MAIN,
      ...argv,
    ],
    {
      env: {
        ...process.env,
        [store]: root,
        OPUM_TASKS_AGENT_PLUGINS: "off",
      },
    },
  );
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  };
}

const ACTOR = ["--actor", "operator", "--actor-kind", "human"];

/** Far more than a pipe holds, so the writer is still writing at the close. */
const LARGE = 600_000;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "otsk747-pipe-"));
  Bun.spawnSync(["git", "init", "-q", root]);
  await mkdir(join(root, ".opum", "tasks"), { recursive: true });
  await writeFile(
    join(root, ".opum", "tasks", "workspace.toml"),
    "schemaVersion = 1\n",
  );
  const created = run(["task", "create", "big", ...ACTOR, "--json"]);
  id = JSON.parse(created.stdout).data.id;
  const file = join(root, ".opum", "tasks", "tasks", `${id}.json`);
  const record = JSON.parse(await readFile(file, "utf8"));
  record.description = "x".repeat(LARGE);
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
});

afterAll(() => rm(root, { recursive: true, force: true }));

for (const format of ["--json", "--plain"])
  test(`a ${format} read whose reader stops early says nothing and exits 1`, async () => {
    const whole = run(["task", "view", id, format]);
    expect(whole.exitCode).toBe(0);
    expect(whole.stdout.length).toBeGreaterThan(LARGE);

    const cut = run(["task", "view", id, format], "stdout");
    expect(cut.stdout).toHaveLength(1);
    expect(cut.stderr).toBe("");
    expect(cut.exitCode).toBe(1);
  });

test("a write whose reader stops early has saved its change once", async () => {
  const cut = run(
    ["task", "edit", id, "--add-note", "noted-once", ...ACTOR, "--json"],
    "stdout",
  );
  expect(cut.stderr).toBe("");
  expect(cut.exitCode).toBe(1);

  const after = run(["task", "view", id, "--json"]);
  expect(after.stderr).toBe("");
  expect(after.stdout.split("noted-once")).toHaveLength(2);
  expect(await readdir(join(root, ".opum", "tasks", "tasks"))).toEqual([
    `${id}.json`,
  ]);
});

test("a closed stderr leaves the exit code at 1", async () => {
  const cut = run(["task", "view", "NONE-1", "--json"], "stderr");
  expect(cut.stdout).toBe("");
  expect(cut.exitCode).toBe(1);
});

// The old variable name makes a command warn on stderr while it still runs.
test("a stderr that breaks during a successful command still ends in 1", () => {
  const argv = ["task", "view", id, "--json"];
  const whole = run(argv, "whole", "QUEST_TASK_STORE");
  expect(whole.stderr).toContain("QUEST_TASK_STORE is deprecated");
  expect(whole.exitCode).toBe(0);
  expect(run(argv, "stderr", "QUEST_TASK_STORE").exitCode).toBe(1);
});

test("any other write error is raised as before", () => {
  const stream = new EventEmitter();
  quietBrokenPipe(stream);
  const full = Object.assign(new Error("ENOSPC: no space left"), {
    code: "ENOSPC",
  });
  expect(() => stream.emit("error", full)).toThrow(full);
});

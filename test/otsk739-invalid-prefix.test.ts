import { expect, test } from "bun:test";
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

import {
  taskIdPrefixProblem,
  type WorkspacePort,
} from "../src/application/workspaces/workspaces.ts";
import { LEGACY_ALIAS_MARKER } from "../src/domain/command-name.ts";

/** OTSK-739: an invalid task ID prefix names its file and the way out. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

const message = (folder: string, shown: string, command = "opum-tasks") =>
  `The task ID prefix in ${folder}/workspace.toml isn't valid: taskIdPrefix = "${shown}". It must start with a letter and contain only letters and digits. Correct the line, or run \`${command} init --reconfigure --task-id-prefix ABC\`.`;

function run(root: string, ...argv: string[]) {
  const env = { ...process.env };
  delete env.OPUM_TASKS_TASK_STORE;
  const result = Bun.spawnSync([process.execPath, MAIN, ...argv], {
    cwd: root,
    env,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

/** Every file below `root`, Git's folder and the id ledger included. */
async function files(root: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      found[path] = await readFile(path, "base64");
    }
  return found;
}

async function withProject(
  folder: string,
  line: string,
  body: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "otsk739-prefix-"));
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    await mkdir(join(root, folder, "tasks"), { recursive: true });
    await writeFile(
      join(root, folder, "workspace.toml"),
      `schemaVersion = 1\n${line}\n`,
    );
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs `argv`, expects the refusal and that no file changed. */
async function expectRefused(
  root: string,
  expected: string,
  ...argv: string[]
): Promise<void> {
  const before = await files(root);
  const result = run(root, ...argv, "--json");
  expect(result.exitCode).toBe(6);
  expect(JSON.parse(result.stderr).message).toBe(expected);
  expect(await files(root)).toEqual(before);
}

/** A Backlog folder with one task, for the importer. */
async function backlogSource(root: string): Promise<string[]> {
  const source = join(root, "source");
  await mkdir(join(source, "backlog", "tasks"), { recursive: true });
  await writeFile(
    join(source, "backlog", "tasks", "task-1.md"),
    "---\nid: task-1\ntitle: One\nstatus: To Do\n---\n\nBody.\n",
  );
  return ["--source", source];
}

// A project that has not moved refuses every write before an id is made, so the
// read-only preview is what reaches the prefix there.
for (const comment of ["", " # ours"])
  test(`.quest${comment}: preview names the legacy file`, async () => {
    await withProject(
      ".quest",
      `taskIdPrefix = "my-app"${comment}`,
      async (root) => {
        const from = await backlogSource(root);
        await expectRefused(
          root,
          message(".quest", "my-app"),
          "migration",
          "backlog",
          "preview",
          ...from,
        );
      },
    );
  });

for (const comment of ["", " # ours"])
  test(`.opum/tasks${comment}: create refuses, reconfigure repairs`, async () => {
    const folder = ".opum/tasks";
    await withProject(
      folder,
      `taskIdPrefix = "my-app"${comment}`,
      async (root) => {
        const create = ["task", "create", "One", ...OPERATOR];
        await expectRefused(root, message(folder, "my-app"), ...create);
        expect(run(root, "task", "list", "--json").exitCode).toBe(0);
        expect(
          run(root, "init", "--reconfigure", "--name", "q", "--json").exitCode,
        ).toBe(0);
        await expectRefused(root, message(folder, "my-app"), ...create);
        const repair = run(
          root,
          "init",
          "--reconfigure",
          "--task-id-prefix",
          "ABC",
          "--json",
        );
        expect(repair.exitCode).toBe(0);
        const created = run(root, ...create, "--json");
        expect(created.exitCode).toBe(0);
        expect(JSON.parse(created.stdout).data.id).toBe("ABC-1");
      },
    );
  });

test("the value is cut to 80 characters", async () => {
  await withProject(
    ".opum/tasks",
    `taskIdPrefix = "my-app${"x".repeat(300)}"`,
    async (root) => {
      await expectRefused(
        root,
        message(".opum/tasks", `my-app${"x".repeat(74)}`),
        "task",
        "create",
        "One",
        ...OPERATOR,
      );
    },
  );
});

const notShown =
  "The task ID prefix in .opum/tasks/workspace.toml isn't valid (its value isn't shown here). It must start with a letter and contain only letters and digits. Correct the line, or run `opum-tasks init --reconfigure --task-id-prefix ABC`.";

const LOGIN = "//someone:notreal@host.example";

const HIDDEN_VALUES: readonly (readonly [string, string])[] = [
  ["a joiner before the slashes", `https\u200d:${LOGIN}`],
  ["a joiner after the colon", `https:\u200d${LOGIN}`],
  ["a byte order mark after the colon", `https:\ufeff${LOGIN}`],
  ["one slash", "https:/someone:notreal@host.example"],
  ["a plain address", `https:${LOGIN}`],
  ["a zero-width space", `https:\u200b${LOGIN}`],
  ["an escape sequence", `https:\u001b[0m${LOGIN}`],
  ["a letter with an accent", "Caf\u00e9"],
];

// The CLI cleans an error envelope once more, so the message is also read
// before that: it must not rely on the envelope.
test("the message itself shows only plain text", async () => {
  const port = {
    inspect: async () => ({ worktreePath: "/project" }),
    exists: async () => true,
  } as unknown as WorkspacePort;
  const problem = (value: string) =>
    taskIdPrefixProblem(port, "/project", value, "opum-tasks");
  for (const [, value] of HIDDEN_VALUES)
    expect(await problem(value)).toBe(notShown);
  // One value per character, so that each is guarded on its own.
  for (const value of [
    "someone:notreal@host.example",
    "a:b",
    "a@b",
    "a/b",
    "a%40b",
  ])
    expect(await problem(value)).toBe(notShown);
  for (const value of ["my-app", "ABC "])
    expect(await problem(value)).toBe(message(".opum/tasks", value));
});

for (const [name, value] of HIDDEN_VALUES)
  test(`a value with ${name} is not shown`, async () => {
    // A JSON string is also a TOML basic string, escapes included.
    await withProject(
      ".opum/tasks",
      `taskIdPrefix = ${JSON.stringify(value)}`,
      async (root) => {
        const result = run(
          root,
          "task",
          "create",
          "One",
          ...OPERATOR,
          "--json",
        );
        expect(result.exitCode).toBe(6);
        expect(JSON.parse(result.stderr).message).toBe(notShown);
        for (const output of [result.stdout, result.stderr]) {
          expect(output).not.toContain("someone");
          expect(output).not.toContain("notreal");
        }
      },
    );
  });

for (const value of ["ABC ", " ABC"])
  test(`the space in "${value}" is shown`, async () => {
    await withProject(
      ".opum/tasks",
      `taskIdPrefix = "${value}"`,
      async (root) => {
        await expectRefused(
          root,
          message(".opum/tasks", value),
          "task",
          "create",
          "One",
          ...OPERATOR,
        );
      },
    );
  });

test(".quest: the suggested command runs, then the preview", async () => {
  await withProject(".quest", 'taskIdPrefix = "my-app"', async (root) => {
    const preview = [
      "migration",
      "backlog",
      "preview",
      ...(await backlogSource(root)),
    ];
    await expectRefused(root, message(".quest", "my-app"), ...preview);
    const repair = run(
      root,
      "init",
      "--reconfigure",
      "--task-id-prefix",
      "ABC",
      "--json",
    );
    expect(repair.exitCode).toBe(0);
    const result = run(root, ...preview, "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ABC-1");
  });
});

test("started as quest, the way out names quest", async () => {
  await withProject(".opum/tasks", 'taskIdPrefix = "my-app"', async (root) => {
    const before = await files(root);
    const result = run(
      root,
      LEGACY_ALIAS_MARKER,
      "task",
      "create",
      "One",
      ...OPERATOR,
      "--json",
    );
    expect(result.exitCode).toBe(6);
    expect(JSON.parse(result.stderr).message).toBe(
      message(".opum/tasks", "my-app", "quest"),
    );
    expect(await files(root)).toEqual(before);
  });
});

test("draft promote and backlog import refuse the same way", async () => {
  await withProject(".opum/tasks", 'taskIdPrefix = "my-app"', async (root) => {
    expect(
      run(root, "draft", "create", "Idea", ...OPERATOR, "--json").exitCode,
    ).toBe(0);
    const drafts = await readdir(join(root, ".opum/tasks", "drafts"));
    const draft = (drafts[0] as string).replace(/\.json$/u, "");
    const expected = message(".opum/tasks", "my-app");
    await expectRefused(root, expected, "draft", "promote", draft, ...OPERATOR);

    const from = await backlogSource(root);
    await expectRefused(
      root,
      expected,
      "migration",
      "backlog",
      "preview",
      ...from,
    );
    await expectRefused(
      root,
      expected,
      "migration",
      "backlog",
      "apply",
      ...from,
      "--digest",
      "0",
      ...OPERATOR,
    );
    // Preserved ids are not made from the configured prefix.
    expect(
      run(
        root,
        "migration",
        "backlog",
        "preview",
        ...from,
        "--preserve-source-ids",
        "--source-family",
        "TASK",
        "--json",
      ).exitCode,
    ).toBe(0);
  });
});

test("a prefix from the command line is refused as before", async () => {
  await withProject(".opum/tasks", 'taskIdPrefix = "T"', async (root) => {
    const result = run(
      root,
      "init",
      "--reconfigure",
      "--task-id-prefix",
      "my-app",
      "--json",
    );
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr).message).toBe(
      "Task ID prefix must start with a letter and contain only letters and digits: my-app",
    );
  });
});

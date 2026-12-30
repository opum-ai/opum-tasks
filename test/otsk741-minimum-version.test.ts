import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { commandManifest } from "../src/application/command-contract.ts";
import { QUEST_VERSION } from "../src/application/version.ts";
import { unmetMinimum } from "../src/domain/minimum-version.ts";

/** OTSK-741: a project can set a minimum version for writing. */

const OPERATOR = ["--actor", "operator-1", "--actor-kind", "human"] as const;
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const FILE = ".opum/tasks/workspace.toml";
const HIGHER = "99.0.0";
const HINT =
  "update with `npm install -g @opum-ai/tasks@latest`; reading still works";

const tooOld = (minimum: string, file = FILE) =>
  `this project needs Opum Tasks ${minimum} or newer to write, and this is ${QUEST_VERSION} ([format] minimum in ${file})`;

const settings = (minimum: string) =>
  `schemaVersion = 1\n\n[format]\nminimum = ${minimum}\n`;

interface Result {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}
type Run = (...argv: string[]) => Result;

function runIn(root: string, store?: string): Run {
  const env = { ...process.env };
  delete env.OPUM_TASKS_TASK_STORE;
  delete env.QUEST_TASK_STORE;
  if (store !== undefined) env.OPUM_TASKS_TASK_STORE = store;
  return (...argv) => {
    const result = Bun.spawnSync([process.execPath, MAIN, ...argv], {
      cwd: root,
      env,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
}

async function put(root: string, path: string, value: unknown): Promise<void> {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
  );
}

/** A real repository with a workspace, so ids are reserved in its ledger. */
async function withProject(
  body: (root: string, run: Run) => Promise<void>,
  folder = ".opum/tasks",
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "otsk741-"));
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    await mkdir(join(root, folder, "tasks"), { recursive: true });
    await put(root, `${folder}/workspace.toml`, "schemaVersion = 1\n");
    await body(root, runIn(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function commit(root: string): void {
  // Background maintenance would add and remove files under the comparison.
  for (const argv of [
    ["add", "-A"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
  ])
    Bun.spawnSync([
      ...["git", "-C", root, "-c", "maintenance.auto=false", "-c", "gc.auto=0"],
      ...argv,
    ]);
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

const errorOf = (result: Result) =>
  JSON.parse(result.stderr) as {
    error_type: string;
    message: string;
    hint: string;
    input: Record<string, unknown>;
  };

/** The refusal of a project that asks for a newer version, whole. */
async function refused(
  root: string,
  run: Run,
  argv: readonly string[],
  minimum: string | null = HIGHER,
  file = FILE,
): Promise<void> {
  const before = await files(root);
  const result = run(...argv, "--json");
  const command = argv.join(" ");
  expect({ command, exit: result.exitCode, stdout: result.stdout }).toEqual({
    command,
    exit: 6,
    stdout: "",
  });
  const error = errorOf(result);
  expect({ command, ...error }).toMatchObject({
    command,
    error_type: "drift",
    input: {
      reason: "minimum_version",
      file,
      minimum,
      version: QUEST_VERSION,
    },
  });
  expect(Object.keys(error.input).sort()).toEqual([
    "file",
    "minimum",
    "reason",
    "version",
  ]);
  if (minimum === null) {
    expect(error.message).toStartWith(
      `the minimum version for writing can't be read ([format] minimum in ${file}).`,
    );
    expect(error.hint).toBe(
      "correct or remove the setting, then retry; reading still works",
    );
  } else {
    expect(error.message).toBe(tooOld(minimum, file));
    expect(error.hint).toBe(HINT);
  }
  expect(await files(root)).toEqual(before);
}

function succeeds(result: Result): Result {
  expect({ exit: result.exitCode, stderr: result.stderr }).toEqual({
    exit: 0,
    stderr: "",
  });
  return result;
}

const create = ["task", "create", "New", ...OPERATOR] as const;

test("test 21: versions are compared in semver order", () => {
  const at = (minimum: string | null, version = "1.0.2") =>
    unmetMinimum({ file: FILE, minimum }, version);
  for (const allowed of ["1.0.2", "1.0.1", "0.9.9", "1.0.2-rc.1", "1.0.2+b.7"])
    expect({ allowed, problem: at(allowed) }).toEqual({
      allowed,
      problem: undefined,
    });
  for (const higher of ["1.0.3", "1.0.10", "1.1.0", "1.1.0-rc.1", "10.0.0"])
    expect({ higher, problem: at(higher) }).toEqual({
      higher,
      problem: { file: FILE, minimum: higher },
    });
  for (const invalid of ["1.1", "v1.1.0", "01.0.0", "1.0.0-01", "", null])
    expect({ invalid, problem: at(invalid) }).toEqual({
      invalid,
      problem: { file: FILE, minimum: null },
    });
  // A pre-release is older than its release, and pre-releases have an order.
  expect(at("1.1.0", "1.1.0-rc.1")).toBeDefined();
  expect(at("1.1.0-rc.10", "1.1.0-rc.9")).toBeDefined();
  expect(at("1.1.0-rc.9", "1.1.0-rc.10")).toBeUndefined();
  expect(at("1.1.0-alpha.1", "1.1.0-alpha")).toBeDefined();
  expect(unmetMinimum(undefined, "1.0.2")).toBeUndefined();
});

test("test 21: one write and one read for each value", async () => {
  await withProject(async (root, run) => {
    succeeds(run(...create));
    const view = () => succeeds(run("task", "view", "T-1", "--json"));
    for (const value of [QUEST_VERSION, "0.9.0", `${QUEST_VERSION}-rc.1`]) {
      await put(root, FILE, settings(`"${value}"`));
      succeeds(run(...create));
      view();
    }
    await put(root, FILE, settings(`"${HIGHER}"`));
    await refused(root, run, create);
    view();
    for (const value of ['"1.1"', "5", "true", '["1.0.0"]']) {
      await put(root, FILE, settings(value));
      await refused(root, run, create, null);
      view();
    }
  });
}, 60_000);

test("a file that does not parse stops writing only when it holds [format]", async () => {
  await withProject(async (root, run) => {
    succeeds(run(...create));
    for (const content of [
      '[format]\nminimum = "1.0.0"\nbroken = \n',
      "\uFEFF[ format ]\nminimum = \n",
      'format.minimum = "1.0.0"\nbroken = \n',
      'format = { minimum = "1.0.0"\n',
      '["format"]\n=\n',
    ]) {
      await put(root, FILE, content);
      await refused(root, run, create, null);
      succeeds(run("task", "view", "T-1", "--json"));
    }
    // Holds none of it: it writes, with one warning.
    await put(root, FILE, "name = \nformatting = 1\n# [format]\n");
    const made = run(...create, "--json");
    expect({ exit: made.exitCode, stderr: made.stderr }).toEqual({
      exit: 0,
      stderr: NOT_TOML,
    });
  });
}, 60_000);

const NOT_TOML = `warning: ${FILE} can't be read as TOML. A minimum version for writing, if there is one, was not read.\n`;
const QUOTE =
  "can't be read as TOML: a whole number beyond 2^53 must be written in quotes";

test("a settings file that can't be read says so", async () => {
  await withProject(async (root, run) => {
    const issue = () =>
      JSON.parse(succeeds(run("doctor", "--json")).stdout).data.issues.filter(
        (entry: { code: string }) => entry.code === "workspace_unreadable",
      );
    await put(root, FILE, 'note = """\n[format]\n');
    expect(issue()).toEqual([
      {
        code: "workspace_unreadable",
        file: FILE,
        hint: "correct the file so that it can be read as TOML; until then a minimum version, if there is one, is not read",
      },
    ]);
    const big = "[work]\nid = 9007199254740993\n";
    await put(root, FILE, big);
    const made = run(...create, "--json");
    expect({ exit: made.exitCode, stderr: made.stderr }).toEqual({
      exit: 0,
      stderr: `warning: ${FILE} ${QUOTE}. A minimum version for writing, if there is one, was not read.\n`,
    });
    expect(issue()[0].hint).toStartWith("write each whole number beyond 2^53");
    // With a minimum beside it, writing stops and the message says why.
    await put(root, FILE, `[format]\nminimum = "0.9.0"\n${big}`);
    const refusal = run(...create, "--json");
    expect(errorOf(refusal).message).toBe(
      `the minimum version for writing can't be read ([format] minimum in ${FILE}). The file ${QUOTE}. Correct the file, or remove the setting.`,
    );
    expect(issue()).toEqual([]);
  });
}, 60_000);

/** Plain, with a byte-order mark, and with CRLF line ends. */
const spellings = (content: string) => [
  content,
  `\uFEFF${content}`,
  content.replaceAll("\n", "\r\n"),
  `\uFEFF${content.replaceAll("\n", "\r\n")}`,
];

test("a `format` that is not the setting stops nothing", async () => {
  await withProject(async (root, run) => {
    for (const content of [
      // Valid files.
      'format = "markdown"\n',
      "format = 3\n",
      '[[format]]\nminimum = "99.0.0"\n',
      // Broken ones, which warn.
      '[export]\nformat = "csv"\nname =\n',
      'format = "csv"\nname =\n',
      "[export]\nformat.minimum = 1\nname =\n",
      "[export]\nformat = {}\nname =\n",
      "format.other = 1\nname =\n",
      'note = """\n[format]\nformat.minimum = 1\n"""\nname =\n',
      "note = '''\n[format]\nformat = {\n'''\nname =\n",
      'note = """a \\""" \n[format]\n"""\nname =\n',
      'note = """\n[format]\n',
    ])
      for (const spelled of spellings(content)) {
        await put(root, FILE, spelled);
        const made = run(...create, "--json");
        const valid =
          content.startsWith("format = ") && !content.includes("name =");
        expect({ spelled, exit: made.exitCode, stderr: made.stderr }).toEqual({
          spelled,
          exit: 0,
          stderr: valid || content.startsWith("[[format]]") ? "" : NOT_TOML,
        });
      }
  });
}, 120_000);

test("a broken file that seems to set a minimum stops writing", async () => {
  await withProject(async (root, run) => {
    for (const content of [
      "[format\nminimum = 1\n",
      '[ "format"   # typo\n',
      "[export]\nname =\n[format]\n",
      'note = """\ntext\n"""\n[format]\nname =\n',
      "note = '''\ntext\n'''\nformat.minimum =\n",
      '# """\n[format]\nname =\n',
      'a = "\\"""\n[format]\n',
      "list = [\n  [1, 2],\n]\nformat = {\n",
      "format . 'minimum' = 1\nname =\n",
    ])
      for (const spelled of spellings(content)) {
        await put(root, FILE, spelled);
        await refused(root, run, create, null);
      }
  });
}, 120_000);

/** A write and `doctor` while the configuration can't be opened. */
async function unopened(run: Run): Promise<void> {
  const warning = `warning: ${FILE} could not be opened, so its settings, and a minimum version if there is one, were not read.\n`;
  const made = run(...create, "--json");
  expect({ exit: made.exitCode, stderr: made.stderr }).toEqual({
    exit: 0,
    stderr: warning,
  });
  // A refused write keeps its envelope on the last line.
  const failed = run("task", "edit", "T-99", "--summary", "s", ...OPERATOR);
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toStartWith(warning);
  const report = succeeds(run("doctor", "--json"));
  const { healthy, issues } = JSON.parse(report.stdout).data;
  expect(healthy).toBe(false);
  expect(issues).toContainEqual({
    code: "workspace_unreadable",
    file: FILE,
    hint: "make it a file that can be read; until then its settings, and a minimum version if there is one, are not read",
  });
}

test("a folder named workspace.toml stops no write", async () => {
  await withProject(async (root, run) => {
    await rm(join(root, FILE));
    await mkdir(join(root, FILE));
    await unopened(run);
  });
}, 60_000);

test("a workspace.toml without read rights stops no write", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    console.log("NOT TESTED HERE: a file without read rights");
    return;
  }
  await withProject(async (root, run) => {
    await put(root, FILE, settings(`"${HIGHER}"`));
    await chmod(join(root, FILE), 0o000);
    try {
      await unopened(run);
    } finally {
      await chmod(join(root, FILE), 0o600);
    }
  });
}, 60_000);

test("without a minimum nothing changes", async () => {
  await withProject(async (root, run) => {
    succeeds(run(...create));
    const commands = [
      ["doctor", "--json"],
      ["task", "list", "--json"],
      ["cleanup", "--confirm", ...OPERATOR, "--json"],
    ];
    const plain = commands.map((argv) => run(...argv));
    for (const content of [
      "schemaVersion = 1\n[format]\n",
      "schemaVersion = 1\n[format]\nother = 1\n",
    ]) {
      await put(root, FILE, content);
      expect(commands.map((argv) => run(...argv))).toEqual(plain);
      const made = succeeds(run(...create, "--json"));
      const { id } = JSON.parse(made.stdout).data;
      await rm(join(root, ".opum", "tasks", "tasks", `${id}.json`));
    }
  });
}, 60_000);

test("a value that is not a version is not shown, a long one is cut", async () => {
  const secret = "made-up-token-741-not-a-real-key";
  await withProject(async (root, run) => {
    await put(root, FILE, settings(`"${secret}"`));
    for (const argv of [create, ["doctor"], ["migrate", "--dry-run"]]) {
      const result = run(...argv, "--json");
      expect(result.stdout + result.stderr).not.toContain("made-up-token");
    }
    const long = `${HIGHER}+${"a".repeat(200)}`;
    await put(root, FILE, settings(`"${long}"`));
    await refused(root, run, create, long.slice(0, 80));
  });
}, 60_000);

test("the minimum comes before the refusals for folders and newer records", async () => {
  // A newer record beside it.
  await withProject(async (root, run) => {
    await put(root, ".opum/tasks/tasks/T-1.json", {
      schemaVersion: 2,
      id: "T-1",
    });
    await put(root, FILE, settings(`"${HIGHER}"`));
    await refused(root, run, [
      ...["task", "edit", "T-1", "--summary", "s"],
      ...OPERATOR,
    ]);
    await refused(root, run, ["init", "--reconfigure", "--name", "x"]);
  });
  // An old folder.
  await withProject(async (root, run) => {
    const file = ".quest/workspace.toml";
    await put(root, file, settings(`"${HIGHER}"`));
    await refused(root, run, create, HIGHER, file);
    await refused(
      root,
      run,
      ["init", "--reconfigure", "--name", "x"],
      HIGHER,
      file,
    );
  }, ".quest");
  // Both folders.
  await withProject(async (root, run) => {
    await mkdir(join(root, ".quest"), { recursive: true });
    await put(root, FILE, settings(`"${HIGHER}"`));
    await refused(root, run, create);
  });
}, 60_000);

/** Every write command of the manifest, with arguments that reach it. */
const WRITES: Readonly<Record<string, readonly string[]>> = {
  "init --reconfigure": ["init", "--reconfigure", "--name", "x"],
  "migration backlog apply": [
    ...["migration", "backlog", "apply", "--source", "."],
    ...["--digest", "d", ...OPERATOR],
  ],
  "migration backlog rollback": [
    ...["migration", "backlog", "rollback", "--digest", "d", ...OPERATOR],
  ],
  "task create": ["task", "create", "New", ...OPERATOR],
  "task edit": ["task", "edit", "T-1", "--summary", "s", ...OPERATOR],
  "task edit-batch": ["task", "edit-batch", "--file", "ops.jsonl", ...OPERATOR],
  "task start": ["task", "start", "T-1", ...OPERATOR],
  "task pause": ["task", "pause", "T-1", ...OPERATOR],
  "task block": [
    ...["task", "block", "T-1", "--question", "Q-1", "--reason", "r"],
    ...OPERATOR,
  ],
  "task unblock": [
    ...["task", "unblock", "T-1", "--question", "Q-1", "--reason", "r"],
    ...OPERATOR,
  ],
  "task complete": ["task", "complete", "T-1", ...OPERATOR],
  "task demote": ["task", "demote", "T-1", "--to", "To Do", ...OPERATOR],
  "task close": [
    ...["task", "close", "T-1", "--resolution", "duplicate"],
    ...["--survivor", "T-2", ...OPERATOR],
  ],
  "task archive": ["task", "archive", "T-1", ...OPERATOR],
  "draft create": ["draft", "create", "New", ...OPERATOR],
  "draft promote": ["draft", "promote", "D-1", ...OPERATOR],
  "draft archive": ["draft", "archive", "D-1", ...OPERATOR],
  "draft edit": ["draft", "edit", "D-1", "--title", "x", ...OPERATOR],
  "draft restore": ["draft", "restore", "D-1", ...OPERATOR],
  "milestone create": ["milestone", "create", "New", ...OPERATOR],
  "milestone edit": ["milestone", "edit", "M-1", "--title", "n", ...OPERATOR],
  "milestone archive": ["milestone", "archive", "M-1", ...OPERATOR],
  "milestone delete": ["milestone", "delete", "M-1", ...OPERATOR],
  "decision create": ["decision", "create", "New", ...OPERATOR],
  "decision edit": ["decision", "edit", "DEC-1", "--title", "n", ...OPERATOR],
  "decision delete": ["decision", "delete", "DEC-1", ...OPERATOR],
  "question ask": [
    ...["question", "ask", "--title", "New", "--recommend", "a"],
    ...["--option", "a=A:x", "--option", "b=B:y", ...OPERATOR],
  ],
  "question answer": [
    "question",
    "answer",
    "Q-1",
    "--choice",
    "a",
    ...OPERATOR,
  ],
  "question withdraw": [
    ...["question", "withdraw", "Q-1", "--reason", "r", ...OPERATOR],
  ],
  cleanup: ["cleanup", "--confirm", ...OPERATOR],
};

/** Every command of the manifest that only reads. */
const READS: Readonly<Record<string, readonly string[]>> = {
  manifest: ["manifest"],
  version: ["version"],
  help: ["help"],
  instructions: ["instructions"],
  "instructions --list": ["instructions", "--list"],
  "instructions <guide>": ["instructions", "overview"],
  completion: ["completion", "bash"],
  "migration backlog preview": [
    ...["migration", "backlog", "preview", "--source", "source"],
  ],
  "migration backlog status": [
    ...["migration", "backlog", "status", "--digest", "d"],
  ],
  "task status-flow": ["task", "status-flow"],
  "task binding": ["task", "binding", "T-1"],
  "task list": ["task", "list"],
  "task list --across-refs": ["task", "list", "--across-refs"],
  "task view": ["task", "view", "T-1"],
  search: ["search", "New"],
  "search --all": ["search", "New", "--all"],
  "draft list": ["draft", "list"],
  "draft view": ["draft", "view", "D-1"],
  "milestone list": ["milestone", "list"],
  "milestone view": ["milestone", "view", "M-1"],
  "decision list": ["decision", "list"],
  "decision view": ["decision", "view", "DEC-1"],
  "question list": ["question", "list"],
  "question view": ["question", "view", "Q-1"],
  overview: ["overview"],
  "overview --worktrees": ["overview", "--worktrees"],
  board: ["board"],
  "board export": ["board", "export", "board.md", "--force"],
  doctor: ["doctor"],
  check: ["check", "--continuity", "--base", "HEAD"],
};

test("test 22: exactly the write commands of the manifest are refused", async () => {
  // Plain `init` refuses a configured project anyway; `agents` is allowed;
  // `migrate` needs an old folder; `browser` is a name of the old command only.
  const apart = new Set(["init", "agents", "migrate", "browser"]);
  const names = (mutates: boolean) =>
    commandManifest.commands
      .filter(
        (entry) =>
          Boolean("mutates" in entry && entry.mutates) === mutates &&
          !apart.has(entry.name),
      )
      .map((entry): string => entry.name)
      .sort();
  expect(names(true)).toEqual(Object.keys(WRITES).sort());
  expect(names(false)).toEqual(Object.keys(READS).sort());

  await withProject(async (root, run) => {
    succeeds(run(...create));
    succeeds(run("draft", "create", "New", ...OPERATOR));
    succeeds(run("milestone", "create", "New", ...OPERATOR));
    succeeds(run("decision", "create", "New", ...OPERATOR));
    succeeds(run(...(WRITES["question ask"] ?? [])));
    await put(root, "ops.jsonl", {
      reference: "T-1",
      operationId: "op-1",
      patch: { summary: "s" },
    });
    await put(
      root,
      "source/backlog/tasks/task-1.md",
      "---\nid: TASK-1\ntitle: imported\nstatus: To Do\n---\n\nText.\n",
    );
    commit(root);
    const free = Object.entries(READS).map(([name, argv]) => ({
      name,
      exit: run(...argv, "--json").exitCode,
    }));

    await put(root, FILE, settings(`"${HIGHER}"`));
    for (const argv of Object.values(WRITES)) await refused(root, run, argv);

    const before = await files(root);
    expect(run("init", "--json").exitCode).toBe(6);
    expect(await files(root)).toEqual(before);

    expect(
      Object.entries(READS).map(([name, argv]) => {
        const result = run(...argv, "--json");
        expect(result.stderr).not.toContain("minimum_version");
        return { name, exit: result.exitCode };
      }),
    ).toEqual(free);
    succeeds(run("cleanup", "--dry-run", ...OPERATOR, "--json"));
    succeeds(
      run("agents", "--update-instructions", "--target", "claude", "--json"),
    );
  });

  await withProject(async (root, run) => {
    const file = ".quest/workspace.toml";
    // A newer record too: the minimum refuses, the dry run names both.
    await put(root, ".quest/tasks/T-1.json", { schemaVersion: 2, id: "T-1" });
    await put(root, file, settings(`"${HIGHER}"`));
    commit(root);
    await refused(root, run, ["migrate"], HIGHER, file);
    const before = await files(root);
    const dry = succeeds(run("migrate", "--dry-run", "--json"));
    expect(JSON.parse(dry.stdout).data.message).toEndWith(
      `Nothing was written. \`opum-tasks migrate\` would refuse: ${tooOld(HIGHER, file)}. .quest/tasks/T-1.json has schemaVersion 2, which Opum Tasks ${QUEST_VERSION} does not know. It would write nothing.`,
    );
    expect(await files(root)).toEqual(before);
    // An unreadable minimum ends in a full stop of its own.
    await put(root, file, settings("5"));
    commit(root);
    const unread = succeeds(run("migrate", "--dry-run", "--json"));
    const { message } = JSON.parse(unread.stdout).data;
    expect(message).toContain("or remove the setting. .quest/tasks/T-1.json");
    expect(message).not.toContain("..");
  }, ".quest");
}, 180_000);

test("an already migrated project gets the same answer from migrate", async () => {
  await withProject(async (root, run) => {
    await put(root, FILE, settings(`"${HIGHER}"`));
    commit(root);
    const result = succeeds(run("migrate", "--json"));
    expect(JSON.parse(result.stdout).data.outcome).toBe("already-migrated");
  });
}, 60_000);

test("init --reconfigure keeps [format] byte for byte", async () => {
  await withProject(async (root, run) => {
    const format = '[format]   # set by hand\r\nminimum\t= "0.9.0"  # keep\r\n';
    await put(root, FILE, `schemaVersion = 1\r\n\r\n${format}`);
    succeeds(
      run(
        ...["init", "--reconfigure", "--name", "x"],
        ...["--task-id-prefix", "ABC", "--skill-source", "none", "--json"],
      ),
    );
    const after = await readFile(join(root, FILE), "utf8");
    expect(after).toContain(format);
    expect(after).toContain('name = "x"');
  });
}, 60_000);

test("with OPUM_TASKS_TASK_STORE only that store's [format] counts", async () => {
  await withProject(async (root) => {
    const store = await mkdtemp(join(tmpdir(), "otsk741-store-"));
    try {
      const run = runIn(root, store);
      await put(root, FILE, settings(`"${HIGHER}"`));
      succeeds(run(...create, "--json"));
      await put(store, FILE, settings(`"${HIGHER}"`));
      await put(root, FILE, "schemaVersion = 1\n");
      await refused(store, run, create);
      const report = succeeds(run("doctor", "--json"));
      expect(JSON.parse(report.stdout).data.healthy).toBe(false);
    } finally {
      await rm(store, { recursive: true, force: true });
    }
  });
}, 60_000);

test("doctor names a minimum that is not met or cannot be read", async () => {
  await withProject(async (root, run) => {
    const issues = () => {
      const data = JSON.parse(succeeds(run("doctor", "--json")).stdout).data;
      return {
        healthy: data.healthy,
        issues: data.issues.filter((issue: { code: string }) =>
          issue.code.startsWith("minimum_version"),
        ),
      };
    };
    await put(root, FILE, settings(`"${HIGHER}"`));
    expect(issues()).toEqual({
      healthy: false,
      issues: [
        {
          code: "minimum_version_not_met",
          file: FILE,
          minimum: HIGHER,
          version: QUEST_VERSION,
          hint: HINT,
        },
      ],
    });
    // Note 5: one full stop between the two sentences of a dry run.
    await put(root, FILE, settings("5"));
    expect(issues()).toMatchObject({
      healthy: false,
      issues: [{ code: "minimum_version_invalid", file: FILE, minimum: null }],
    });
    await put(root, FILE, settings('"0.9.0"'));
    expect(issues().issues).toEqual([]);
  });
}, 60_000);

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  migrateDataDirectory,
  MigrationConflict,
} from "../src/application/migration/data-directory-migrate.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-763: `migrate` changes only the paths it means to change, and stops
 * before the first write if it would change anything else. A record's own text
 * (a task description quoting a `$schema=` comment line, a Windows path, a
 * JSON escape) is never a schema comment to rewrite, and a rewrite of a JSON
 * file is refused unless it provably changed nothing but `$schema` values.
 * Every fixture is a real git repository in a temporary directory.
 */

setDefaultTimeout(60_000);

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
afterEach(async () => {
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** A committed git worktree holding the given files, always with a
 * `.quest/workspace.toml`, on a branch with core.autocrlf off. */
async function repo(files: Record<string, string>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk763-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "work"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const all = {
    ".quest/workspace.toml": "schemaVersion = 1\n",
    ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  return root;
}

async function migrate(root: string, ...extra: string[]) {
  process.env.OPUM_TASKS_TASK_STORE = root;
  return runQuest(["migrate", ...extra, "--json"], false, false);
}

/** Every file's bytes outside `.git`, as one comparable text. */
async function treeBytes(root: string): Promise<string> {
  const lines: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (
      await readdir(directory, { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        lines.push(`${path}/`);
        await visit(path);
      } else lines.push(`${path} ${(await readFile(path)).toString("latin1")}`);
    }
  };
  await visit(root);
  return lines.join("\n");
}

/* O: an ordinary migration, byte for byte as before. */

const O_FILES: Record<string, string> = {
  ".quest/tasks/T-1.json": `{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"mentions .quest/ in a title"}\n`,
  // A byte-order mark, CRLF line ends, a space before the colon, the number
  // 1.50, and é once as \u00e9 and once as itself; the value as it stands in
  // the file, with JSON-escaped backslashes.
  ".quest/tasks/T-2.json": `\uFEFF{"n":1.50,"$schema" : "..\\\\..\\\\.quest\\\\schemas\\\\task.json","a":"\\u00e9","b":"é"}\r\n`,
  ".quest/planning.json": `{"milestones":[{"id":"m-1","$schema":"../schemas/planning.json"}]}\n`,
  ".quest/schemas/task.json": `{"$schema":"https://json-schema.org/draft/2020-12/schema"}\n`,
  ".quest/notes/a.yaml": `# yaml-language-server: $schema=../../.quest/schemas/a.json\n`,
  ".quest/notes/b.toml": `# $schema=..\\..\\.quest\\schemas\\b.json\n`,
  ".quest/notes/c.md": `"$schema": "../schemas/c.json" and, further down, body .quest/\n`,
};

const O_AFTER: Record<string, string> = {
  ".opum/tasks/tasks/T-1.json": `{"$schema":"../schemas/task.json","id":"T-1","title":"mentions .quest/ in a title"}\n`,
  ".opum/tasks/tasks/T-2.json": `\uFEFF{"n":1.50,"$schema" : "..\\\\schemas\\\\task.json","a":"\\u00e9","b":"é"}\r\n`,
  ".opum/tasks/planning.json": `{"milestones":[{"id":"m-1","$schema":"../../schemas/planning.json"}]}\n`,
  ".opum/tasks/schemas/task.json": `{"$schema":"https://json-schema.org/draft/2020-12/schema"}\n`,
  ".opum/tasks/notes/a.yaml": `# yaml-language-server: $schema=../schemas/a.json\n`,
  ".opum/tasks/notes/b.toml": `# $schema=..\\schemas\\b.json\n`,
  ".opum/tasks/notes/c.md": `"$schema": "../schemas/c.json" and, further down, body .quest/\n`,
  ".opum/tasks/workspace.toml": `schemaVersion = 1\n`,
};

test("O: an ordinary migration is byte for byte as before", async () => {
  const root = await repo(O_FILES);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  const data = JSON.parse(result.stdout).data;
  expect(data.outcome).toBe("migrated");
  const names = data.rewrites.map((r: { path: string }) => r.path).sort();
  expect(names).toEqual([
    ".opum/tasks/notes/a.yaml",
    ".opum/tasks/notes/b.toml",
    ".opum/tasks/planning.json",
    ".opum/tasks/tasks/T-1.json",
    ".opum/tasks/tasks/T-2.json",
  ]);
  for (const rewrite of data.rewrites) expect(rewrite.kind).toBe("schema-path");
  expect(await exists(join(root, ".quest"))).toBe(false);
  for (const [path, expected] of Object.entries(O_AFTER)) {
    const bytes = await readFile(join(root, path));
    expect(Buffer.compare(bytes, Buffer.from(expected, "utf8")), path).toBe(0);
  }
});

test("P1: a $schema= line inside a TOML text value is refused before any write, naming file and line", async () => {
  const root = await repo({
    ".quest/notes/embedded.toml":
      'note = """\n# $schema=../../.quest/schemas/x.json\n"""\n',
    ".quest/tasks/T-1.json":
      '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"ordinary"}\n',
  });
  const before = await treeBytes(root);
  for (const extra of [[], ["--dry-run"]]) {
    const result = await migrate(root, ...extra);
    expect(result.exitCode, result.stderr).toBe(5);
    const { message } = JSON.parse(result.stderr);
    expect(message).toContain(".quest/notes/embedded.toml");
    expect(message).toContain("line 2");
    expect(message).toContain("Nothing was written");
    expect(message).toContain("by hand");
    expect(message).toContain("move the text");
    expect(message).toContain("run migrate again");
    expect(await treeBytes(root)).toBe(before);
  }
});

test("P2: a $schema= line inside a YAML block scalar is refused before any write, naming file and line", async () => {
  for (const extension of ["yaml", "yml"]) {
    const root = await repo({
      [`.quest/notes/embedded.${extension}`]:
        "note: |\n  # $schema=../../.quest/schemas/x.json\n",
      ".quest/tasks/T-1.json":
        '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"ordinary"}\n',
    });
    const before = await treeBytes(root);
    const result = await migrate(root);
    expect(result.exitCode, result.stderr).toBe(5);
    const { message } = JSON.parse(result.stderr);
    expect(message).toContain(`.quest/notes/embedded.${extension}`);
    expect(message).toContain("line 2");
    expect(message).toContain("Nothing was written");
    expect(message).toContain("by hand");
    expect(message).toContain("run migrate again");
    expect(await treeBytes(root)).toBe(before);
  }
});

test("P3: an unparseable TOML file is rewritten as before, not refused", async () => {
  const root = await repo({
    ".quest/notes/bad.toml":
      'note = """\n# $schema=../../.quest/schemas/x.json\n',
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(join(root, ".opum/tasks/notes/bad.toml"), "utf8")).toBe(
    'note = """\n# $schema=../schemas/x.json\n',
  );
});

/* Texts that must come through unchanged. `P` names the comment line a person
 * quoted: `$schema=../../.lore/schemas/x.schema.json`. Every record is the
 * complete record below, written with JSON.stringify and a line break. */

const P = "$schema=../../.lore/schemas/x.schema.json";
const DOC = "https://example.invalid/a";

/** A placeholder no text holds; E5 and E10 swap it for an escape JSON.stringify
 * never writes (`\u00e9`, `\/`), after the record is serialized. */
const ESC = "\uE000";

function completeRecord(
  description: string,
  implementationNotes: readonly string[] = [],
): Record<string, unknown> {
  return {
    id: "T-1",
    aliases: [],
    title: "Made-up",
    status: "To Do",
    description,
    acceptanceCriteria: [],
    definitionOfDone: [],
    plan: [],
    implementationNotes: [...implementationNotes],
    comments: [],
    labels: [],
    documentation: [DOC],
    dependencies: [],
    createdAt: "2026-01-02T03:04:05.000Z",
    updatedAt: "2026-01-02T03:04:05.000Z",
    blockers: [],
    gates: [],
    gateEvents: [],
  };
}

function recordFile(
  record: Record<string, unknown>,
  indent: number | undefined,
  replacement?: string,
): string {
  let text = JSON.stringify(record, null, indent) + "\n";
  if (replacement !== undefined) text = text.replaceAll(ESC, replacement);
  return text;
}

/** One E case: the description a person wrote, and the bytes the finished file
 * holds where JSON.stringify would write something else. */
interface ECase {
  readonly name: string;
  readonly description: string;
  readonly text?: string;
  readonly replacement?: string;
}

const E_CASES: readonly ECase[] = [
  { name: "E1", description: `see "${P}" there` },
  { name: "E2", description: `${P}\nnext` },
  { name: "E3", description: `${P}\tnext` },
  { name: "E4", description: `${P}\\ next` },
  {
    name: "E5",
    description: `${P}${ESC} next`,
    text: `${P}\u00e9 next`,
    replacement: "\\u00e9",
  },
  { name: "E6", description: `${P}\u0007 next` },
  { name: "E7", description: `${P}\r next` },
  { name: "E8", description: `${P}\b next` },
  { name: "E9", description: `${P}\f next` },
  {
    name: "E10",
    description: `${P}${ESC} next`,
    text: `${P}/ next`,
    replacement: "\\/",
  },
  { name: "E11", description: `"${P}," she said` },
  { name: "E12", description: `${P} next` },
  { name: "E13", description: `see ${P}` },
  { name: "E14", description: `$schema=..\\..\\.lore\\x.json next` },
];

/** One E text in one storage: migrated with exit 0, no rewrites, the record
 * byte for byte as it was, and the moved record read back whole and healthy. */
async function expectUnchanged(
  c: ECase,
  storage: "one-line" | "indented",
): Promise<void> {
  const label = `${c.name} ${storage}`;
  const indent = storage === "one-line" ? undefined : 2;
  const fileText = recordFile(
    completeRecord(c.description),
    indent,
    c.replacement,
  );
  if (c.replacement !== undefined)
    expect(
      JSON.parse(fileText),
      `${label}: the file is valid JSON`,
    ).toBeTruthy();
  const root = await repo({ ".quest/tasks/T-1.json": fileText });
  const before = await readFile(join(root, ".quest/tasks/T-1.json"));
  const result = await migrate(root);
  expect(result.exitCode, `${label}: ${result.stderr}`).toBe(0);
  expect(JSON.parse(result.stdout).data.rewrites, `${label}: rewrites`).toEqual(
    [],
  );
  const after = await readFile(join(root, ".opum/tasks/tasks/T-1.json"));
  expect(
    Buffer.compare(after, before),
    `${label}: the record's bytes are unchanged`,
  ).toBe(0);
  const list = await runQuest(["task", "list", "--json"], false, false);
  expect(list.exitCode, `${label}: ${list.stderr}`).toBe(0);
  const view = await runQuest(["task", "view", "T-1", "--json"], false, false);
  expect(view.exitCode, `${label}: ${view.stderr}`).toBe(0);
  expect(
    JSON.parse(view.stdout).data.description,
    `${label}: description`,
  ).toBe(c.text ?? c.description);
  const doctor = await runQuest(["doctor", "--json"], false, false);
  expect(doctor.exitCode, `${label}: ${doctor.stderr}`).toBe(0);
  expect(JSON.parse(doctor.stdout).data.healthy, `${label}: doctor`).toBe(true);
}

for (const c of E_CASES) {
  test(`${c.name}: a quoted or escaped mention is never a schema comment`, async () => {
    for (const storage of ["one-line", "indented"] as const)
      await expectUnchanged(c, storage);
  });
}

/* The same texts as people write them, stored indented. */

const K1_TEXT = `The line # yaml-language-server: ${P} is wrong`;
const K2_TEXT = `see "# yaml-language-server: $schema=../../.lore/schemas/<slug>.schema.json" (quoted)`;
const K6_TEXT = `the key: written as "$schema": "../../.quest/schemas/task.json" in the file`;
const K7_TEXT =
  "Decisions belong to the tracker, and this paragraph says so at length. " +
  `A template carries an editor comment, "# yaml-language-server: $schema=../../.lore/schemas/<slug>.schema.json" (see decision 6, section 3), and the comment stays relative so the file keeps working wherever it moves. ` +
  "That is the whole point of a relative path, and the third paragraph closes the finding.";
const K8_TEXT =
  `A finding: $schema=../../.lore/schemas/a.schema.json, one level short after the move; ` +
  `then "# yaml-language-server: $schema=…" with a real ellipsis; ` +
  `then the key as \\"$schema\\": \\"…\\", with the backslashes really in the text.`;

const K_CASES: readonly {
  readonly name: string;
  readonly text: string;
  readonly notes?: boolean;
  readonly readBack?: boolean;
}[] = [
  { name: "K1", text: K1_TEXT },
  { name: "K2", text: K2_TEXT, readBack: true },
  { name: "K6", text: K6_TEXT },
  { name: "K7", text: K7_TEXT, readBack: true },
  { name: "K8", text: K8_TEXT, notes: true, readBack: true },
];

for (const c of K_CASES) {
  test(`${c.name}: text written as a person writes it comes through unchanged`, async () => {
    const fileText = recordFile(
      completeRecord(c.text, c.notes ? [c.text] : []),
      2,
    );
    const root = await repo({ ".quest/tasks/T-1.json": fileText });
    const before = await readFile(join(root, ".quest/tasks/T-1.json"));
    const result = await migrate(root);
    expect(result.exitCode, `${c.name}: ${result.stderr}`).toBe(0);
    expect(
      JSON.parse(result.stdout).data.rewrites,
      `${c.name}: rewrites`,
    ).toEqual([]);
    const after = await readFile(join(root, ".opum/tasks/tasks/T-1.json"));
    expect(
      Buffer.compare(after, before),
      `${c.name}: the record's bytes are unchanged`,
    ).toBe(0);
    if (!c.readBack) return;
    const list = await runQuest(["task", "list", "--json"], false, false);
    expect(list.exitCode, `${c.name}: ${list.stderr}`).toBe(0);
    const view = await runQuest(
      ["task", "view", "T-1", "--json"],
      false,
      false,
    );
    expect(view.exitCode, `${c.name}: ${view.stderr}`).toBe(0);
    expect(
      JSON.parse(view.stdout).data.description,
      `${c.name}: description`,
    ).toBe(c.text);
    const doctor = await runQuest(["doctor", "--json"], false, false);
    expect(doctor.exitCode, `${c.name}: ${doctor.stderr}`).toBe(0);
    expect(JSON.parse(doctor.stdout).data.healthy, `${c.name}: doctor`).toBe(
      true,
    );
  });
}

/* The guard: a rewrite of a JSON file that would change anything but `$schema`
 * values stops the whole run before the first write. */

const ORDINARY = `{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"ordinary"}\n`;
/** A key that rule 1 mistakes for `$schema`: JSON reads it as `a"$schema`. */
const MISLEADING = `{"id":"T-2","a\\"$schema":"../../.quest/schemas/task.json"}\n`;
const MANAGED =
  "notes\n<!-- quest:agent-instructions:begin -->\nsee .quest/ files\n<!-- quest:agent-instructions:end -->\nmore\n";
const CLAUDE_MD = "CLAUDE.md";

/** A run whose guard refusal leaves the workspace exactly as it was. */
async function expectRefusal(
  root: string,
  result: { exitCode: number; stdout: string; stderr: string },
  named: string,
  unnamed: string,
): Promise<void> {
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(named);
  expect(message).not.toContain(unnamed);
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
  expect(git(root, ["status", "--porcelain"])).toBe("");
}

test("R1: a real run refuses a rewrite that changes more than $schema, naming the file", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": ORDINARY,
    ".quest/tasks/T-2.json": MISLEADING,
    CLAUDE_MD: MANAGED,
  });
  const before = await treeBytes(root);
  const result = await migrate(root);
  await expectRefusal(root, result, "T-2", "T-1");
  expect(await treeBytes(root)).toBe(before);
});

test("R2: the refusal survives a dry run, naming the file and writing nothing", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": ORDINARY,
    ".quest/tasks/T-2.json": MISLEADING,
    CLAUDE_MD: MANAGED,
  });
  const before = await treeBytes(root);
  const result = await migrate(root, "--dry-run");
  await expectRefusal(root, result, "T-2", "T-1");
  expect(await treeBytes(root)).toBe(before);
});

/** A stand-in rewrite that damages exactly T-1, for the S cases. */
function damaging(transform: (text: string) => string) {
  return (_root: string, path: string, text: string) =>
    path === ".quest/tasks/T-1.json" ? transform(text) : null;
}

async function expectDirectRefusal(
  transform: (text: string) => string,
): Promise<void> {
  const root = await repo({ ".quest/tasks/T-1.json": ORDINARY });
  const before = await treeBytes(root);
  const statusBefore = git(root, ["status", "--porcelain"]);
  const steps: string[] = [];
  let caught: unknown;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      cwd: root,
      onStep: (step) => steps.push(step),
      rewrite: damaging(transform),
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MigrationConflict);
  expect((caught as Error).message).toContain(".quest/tasks/T-1.json");
  expect(steps).toEqual([]);
  expect(await treeBytes(root)).toBe(before);
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
  expect(git(root, ["status", "--porcelain"])).toBe(statusBefore);
}

test("S1: a rewrite whose result is not JSON is refused", async () => {
  await expectDirectRefusal((text) => `${text}not json`);
});

test("S2: a rewrite that changes another field's text is refused", async () => {
  await expectDirectRefusal((text) => text.replace("ordinary", "other words"));
});

test("S3: a rewrite that drops a field is refused", async () => {
  await expectDirectRefusal((text) => text.replace('"id":"T-1",', ""));
});

test("S4: a rewrite that reorders the keys is refused", async () => {
  await expectDirectRefusal(
    () => `{"$schema":"../schemas/task.json","title":"ordinary","id":"T-1"}\n`,
  );
});

test("S5: a rewrite that puts a wrong $schema path is refused", async () => {
  await expectDirectRefusal((text) =>
    text.replace(
      '"$schema":"../../.quest/schemas/task.json"',
      '"$schema":"../schemas/other.json"',
    ),
  );
});

test("B1: a record that is not JSON and needs no rewrite moves unchanged", async () => {
  const root = await repo({ ".quest/tasks/T-1.json": `{"id":"T-1",` });
  const before = await readFile(join(root, ".quest/tasks/T-1.json"));
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  const after = await readFile(join(root, ".opum/tasks/tasks/T-1.json"));
  expect(Buffer.compare(after, before)).toBe(0);
});

test("B2: a record that is not JSON and needs a $schema rewrite is refused", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": `{"id":"T-1","$schema":"../../.quest/schemas/task.json",`,
  });
  const before = await treeBytes(root);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain("not valid JSON");
  expect(message).toContain(".quest/tasks/T-1.json");
  expect(await treeBytes(root)).toBe(before);
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
});

test("I1: damage an interrupted run left counts as an uncommitted change", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": ORDINARY,
    ".quest/tasks/T-2.json": MISLEADING,
    CLAUDE_MD: MANAGED,
  });
  // The wrongly rewritten path an interrupted old run left on disk.
  await writeFile(
    join(root, ".quest/tasks/T-2.json"),
    `{"id":"T-2","a\\"$schema":"../schemas/task.json"}\n`,
  );
  const before = await treeBytes(root);
  const statusBefore = git(root, ["status", "--porcelain"]);
  expect(statusBefore).toContain(".quest/tasks/T-2.json");
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain(".quest/tasks/T-2.json");
  expect(message).toContain("git restore");
  expect(await treeBytes(root)).toBe(before);
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
  expect(git(root, ["status", "--porcelain"])).toBe(statusBefore);
});

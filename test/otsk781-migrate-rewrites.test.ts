import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  MigrationConflict,
  migrateDataDirectory,
} from "../src/application/migration/data-directory-migrate.ts";
import { runQuest } from "../src/cli/main.ts";

/** OTSK-781: migrate compares the parsed content of YAML and TOML files with the rewrite it expects, across every document. */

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

async function repo(
  files: Record<string, string>,
  links: Record<string, string> = {},
): Promise<string> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "otsk781-rewrite-")),
  );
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
  for (const [name, target] of Object.entries(links)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await symlink(target, join(root, name));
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

test("P1 YAML: a quoted $schema key has its path adjusted and is not taken for damage", async () => {
  const root = await repo({
    ".quest/notes/a.yaml":
      '"$schema": "../../.quest/schemas/x.json"\ntitle: note\n',
    ".quest/notes/a.yml":
      '"$schema": "../../.quest/schemas/y.json"\ntitle: other\n',
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(join(root, ".opum/tasks/notes/a.yaml"), "utf8")).toBe(
    '"$schema": "../schemas/x.json"\ntitle: note\n',
  );
  expect(await readFile(join(root, ".opum/tasks/notes/a.yml"), "utf8")).toBe(
    '"$schema": "../schemas/y.json"\ntitle: other\n',
  );
  expect(await exists(join(root, ".quest"))).toBe(false);
});

test("P1 TOML: a quoted $schema key stays as it is and is not taken for damage", async () => {
  const root = await repo({
    ".quest/notes/a.toml":
      '"$schema" = "../../.quest/schemas/x.json"\ntitle = "note"\n',
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(join(root, ".opum/tasks/notes/a.toml"), "utf8")).toBe(
    '"$schema" = "../../.quest/schemas/x.json"\ntitle = "note"\n',
  );
});

test("P1 TOML: a $schema key with = inside a text stays byte for byte as it is", async () => {
  const text = 'example = \'"$schema" = "../../.quest/schemas/x.json"\'\n';
  const root = await repo({ ".quest/notes/example.toml": text });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(
    await readFile(join(root, ".opum/tasks/notes/example.toml"), "utf8"),
  ).toBe(text);
});

test("P1: an unquoted YAML $schema key is left as the rewrite rules decide", async () => {
  const root = await repo({
    ".quest/notes/a.yaml":
      "# $schema=../../.quest/schemas/comment.json\n$schema: .quest/schemas/x.json\ntitle: note\n",
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(join(root, ".opum/tasks/notes/a.yaml"), "utf8")).toBe(
    "# $schema=../schemas/comment.json\n$schema: .quest/schemas/x.json\ntitle: note\n",
  );
});

test("P1: a $schema key the text rule leaves alone doesn't stop migrate, also beside a schema comment", async () => {
  const comment = "# $schema=../../.quest/schemas/x.json\n";
  const bodies: Record<string, string> = {
    "plain.yaml": "$schema: ../../.quest/schemas/x.json\n",
    "single.yaml": "'$schema': '../../.quest/schemas/x.json'\n",
    "value.yaml": '"$schema": ../../.quest/schemas/x.json\n',
    "single.toml": "'$schema' = '../../.quest/schemas/x.json'\n",
  };
  const root = await repo(
    Object.fromEntries(
      Object.entries(bodies).map(([name, body]) => [
        `.quest/notes/${name}`,
        `${comment}${body}`,
      ]),
    ),
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  for (const [name, body] of Object.entries(bodies))
    expect(await readFile(join(root, ".opum/tasks/notes", name), "utf8")).toBe(
      `# $schema=../schemas/x.json\n${body}`,
    );
});

test('P1: a YAML text that quotes `"$schema"="..."` stays as it is, also in a file that cannot be parsed', async () => {
  const text =
    'note: !own |\n  "$schema"="../../.quest/schemas/x.json"\ntitle: note\n';
  const root = await repo({ ".quest/notes/tag.yaml": text });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(join(root, ".opum/tasks/notes/tag.yaml"), "utf8")).toBe(
    text,
  );
});

test("P1: a $schema= line inside a TOML multi-line text is still refused", async () => {
  const root = await repo({
    ".quest/notes/embedded.toml":
      'note = """\n# $schema=../../.quest/schemas/x.json\n"""\n',
  });
  const before = await treeBytes(root);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  expect(JSON.parse(result.stderr).message).toContain(
    ".quest/notes/embedded.toml",
  );
  expect(await treeBytes(root)).toBe(before);
});

test("P2: a $schema= line inside a multi-line text in the second YAML document is refused", async () => {
  const root = await repo({
    ".quest/notes/two.yaml":
      "---\ntitle: first\n---\nnote: |\n  # $schema=../../.quest/schemas/x.json\n",
  });
  const before = await treeBytes(root);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  expect(JSON.parse(result.stderr).message).toContain(".quest/notes/two.yaml");
  expect(await treeBytes(root)).toBe(before);
});

test("P2: two ordinary YAML documents with a schema comment migrate", async () => {
  const root = await repo({
    ".quest/notes/two.yaml":
      "---\n# $schema=../../.quest/schemas/x.json\ntitle: first\n---\ntitle: second\n",
  });
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(await readFile(join(root, ".opum/tasks/notes/two.yaml"), "utf8")).toBe(
    "---\n# $schema=../schemas/x.json\ntitle: first\n---\ntitle: second\n",
  );
});

const MANAGED =
  "notes\n<!-- quest:agent-instructions:begin -->\nsee .quest/ files\n<!-- quest:agent-instructions:end -->\nmore\n";
const MANAGED_AFTER =
  "notes\n<!-- quest:agent-instructions:begin -->\nsee .opum/tasks/ files\n<!-- quest:agent-instructions:end -->\nmore\n";

test("P3: a link changed locally is refused as an uncommitted change naming the link", async () => {
  const root = await repo(
    {
      "docs/original.md": MANAGED,
      "docs/other.md": MANAGED,
    },
    { "AGENTS.md": "docs/original.md" },
  );
  await rm(join(root, "AGENTS.md"));
  await symlink("docs/other.md", join(root, "AGENTS.md"));
  expect(git(root, ["status", "--porcelain"])).toContain("AGENTS.md");
  const before = await treeBytes(root);
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const { message } = JSON.parse(result.stderr);
  expect(message).toContain("AGENTS.md");
  expect(message).toContain("uncommitted changes");
  expect(await treeBytes(root)).toBe(before);
});

test("P3: an uncommitted link to a file migrate doesn't change doesn't stop it", async () => {
  const root = await repo({ "AGENTS.md": "own notes\n" });
  await symlink("AGENTS.md", join(root, "CLAUDE.md"));
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect((await lstat(join(root, "CLAUDE.md"))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe("own notes\n");
  expect(await exists(join(root, ".quest"))).toBe(false);
});

test("P3: a clean link to another file inside the project still migrates", async () => {
  const root = await repo(
    { "docs/agents.md": MANAGED },
    { "AGENTS.md": "docs/agents.md" },
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect((await lstat(join(root, "AGENTS.md"))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(root, "docs/agents.md"), "utf8")).toBe(
    MANAGED_AFTER,
  );
  expect(await exists(join(root, ".quest"))).toBe(false);
});

const TASK_JSON =
  '{"$schema":"../../.quest/schemas/task.json","id":"T-1","title":"one"}\n';

test("P4: a file changed while migrate runs stops it and the foreign edit stays", async () => {
  const root = await repo({
    ".quest/tasks/T-1.json": TASK_JSON,
    "CLAUDE.md": MANAGED,
  });
  let failure: unknown;
  let changed = false;
  try {
    await migrateDataDirectory(root, {
      dryRun: false,
      onStep: (step) => {
        if (step === "rewrite" && !changed) {
          changed = true;
          writeFileSync(join(root, "CLAUDE.md"), "foreign edit\n");
        }
      },
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(MigrationConflict);
  const message = failure instanceof Error ? failure.message : "";
  expect(message).toContain("CLAUDE.md");
  expect(message).toContain("changed while migrate was running");
  expect(message).toContain("migrate again");
  expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(
    "foreign edit\n",
  );
  expect(await readFile(join(root, ".quest/tasks/T-1.json"), "utf8")).toBe(
    TASK_JSON,
  );
  expect(await exists(join(root, ".quest"))).toBe(true);
  expect(await exists(join(root, ".opum"))).toBe(false);
});

// chmod does not take write permission away on Windows, so this step back can't be forced there.
test.skipIf(process.platform === "win32")(
  "P4: during the step back a file changed by somebody else is left alone and named",
  async () => {
    const root = await repo({
      ".quest/tasks/T-1.json": TASK_JSON,
      "CLAUDE.md": MANAGED,
    });
    await mkdir(join(root, ".opum"));
    await chmod(join(root, ".opum"), 0o555);
    let failure: unknown;
    try {
      await migrateDataDirectory(root, {
        dryRun: false,
        onStep: (step) => {
          if (step === "rewritten") {
            writeFileSync(join(root, "CLAUDE.md"), "foreign edit\n");
          }
        },
      });
    } catch (error) {
      failure = error;
    }
    await chmod(join(root, ".opum"), 0o755);
    expect(failure).toBeInstanceOf(MigrationConflict);
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toContain("CLAUDE.md");
    expect(message).toContain("changed by somebody else");
    expect(message).toContain("migrate again");
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(
      "foreign edit\n",
    );
    expect(await readFile(join(root, ".quest/tasks/T-1.json"), "utf8")).toBe(
      TASK_JSON,
    );
    expect(await exists(join(root, ".opum/tasks"))).toBe(false);
  },
);

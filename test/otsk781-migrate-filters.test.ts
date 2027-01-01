import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runQuest } from "../src/cli/main.ts";

/** OTSK-781: migrate refuses before moving a folder when Git's content filter
 * would no longer cover the files at their new path. */

setDefaultTimeout(60_000);

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
afterEach(async () => {
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const TASK = '{"id":"T-1","title":"one"}\n';
const posixTest = test.skipIf(process.platform === "win32");

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function configureFilter(root: string, name: string): void {
  for (const kind of ["clean", "smudge"])
    git(root, ["config", `filter.${name}.${kind}`, "tr a-zA-Z n-za-mN-ZA-M"]);
  git(root, ["config", `filter.${name}.required`, "true"]);
}

function rot13(text: string): string {
  return text.replace(/[A-Za-z]/gu, (char) => {
    const base = char <= "Z" ? 65 : 97;
    return String.fromCharCode(((char.charCodeAt(0) - base + 13) % 26) + base);
  });
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function repo(
  files: Record<string, string>,
  options: {
    readonly workspace?: string;
    readonly filters?: readonly string[];
  } = {},
): Promise<{ root: string; repoRoot: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "otsk781-filter-")));
  roots.push(base);
  const repoRoot = base;
  const root =
    options.workspace === undefined ? base : join(base, options.workspace);
  if (root !== base) await mkdir(root, { recursive: true });
  git(repoRoot, ["init", "-q", "-b", "work"]);
  git(repoRoot, ["config", "core.autocrlf", "false"]);
  for (const name of options.filters ?? []) configureFilter(repoRoot, name);
  const all = {
    ".quest/workspace.toml": "schemaVersion = 1\n",
    ".quest/tasks/T-1.json": TASK,
    ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    const target = join(root, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  return { root, repoRoot };
}

async function migrate(root: string, ...extra: string[]) {
  process.env.OPUM_TASKS_TASK_STORE = root;
  return runQuest(["migrate", ...extra, "--json"], false, false);
}

posixTest(
  "a lost content filter is refused with exit 5 and nothing is written",
  async () => {
    const { root } = await repo(
      { ".gitattributes": ".quest/** filter=secret diff=secret\n" },
      { filters: ["secret"] },
    );
    const result = await migrate(root);
    expect(result.exitCode, result.stderr).toBe(5);
    const error = JSON.parse(result.stderr) as {
      error_type: string;
      message: string;
    };
    expect(error.error_type).toBe("conflict");
    expect(error.message).toContain(".quest/tasks/T-1.json");
    expect(error.message).toContain("secret");
    expect(error.message).toContain("Nothing was written.");
    expect(error.message).toEndWith(
      "Add this line to .gitattributes and commit it, then run migrate again: .opum/tasks/** filter=secret diff=secret",
    );
    expect(existsSync(join(root, ".quest"))).toBe(true);
    expect(await exists(join(root, ".opum"))).toBe(false);
    expect(await readFile(join(root, ".quest/tasks/T-1.json"), "utf8")).toBe(
      TASK,
    );
    expect(git(root, ["status", "--porcelain"])).toBe("");
  },
);

posixTest(
  "the line from the refusal makes the move stage filtered text",
  async () => {
    const { root } = await repo(
      { ".gitattributes": ".quest/** filter=secret diff=secret\n" },
      { filters: ["secret"] },
    );
    const refused = await migrate(root);
    expect(refused.exitCode, refused.stderr).toBe(5);
    const error = JSON.parse(refused.stderr) as { message: string };
    const marker = "then run migrate again: ";
    const at = error.message.lastIndexOf(marker);
    expect(at).toBeGreaterThanOrEqual(0);
    const line = error.message.slice(at + marker.length);
    expect(line).toBe(".opum/tasks/** filter=secret diff=secret");
    const attrs = join(root, ".gitattributes");
    await writeFile(attrs, `${await readFile(attrs, "utf8")}${line}\n`);
    git(root, ["add", ".gitattributes"]);
    git(root, [
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "cover moved folder",
    ]);
    const moved = await migrate(root);
    expect(moved.exitCode, moved.stderr).toBe(0);
    expect(existsSync(join(root, ".quest"))).toBe(false);
    expect(git(root, ["show", ":.opum/tasks/tasks/T-1.json"])).toBe(
      rot13(TASK),
    );
  },
);

posixTest(
  "one filtered file beside an unfiltered one gets exact lines",
  async () => {
    const { root } = await repo(
      {
        ".gitattributes": ".quest/tasks/T-1.json filter=secret diff=secret\n",
      },
      { filters: ["secret"] },
    );
    const result = await migrate(root);
    expect(result.exitCode, result.stderr).toBe(5);
    const error = JSON.parse(result.stderr) as {
      message: string;
      input?: { lines?: string[] };
    };
    expect(error.message).toContain("1 tracked file");
    expect(error.message).toContain('"input.lines"');
    expect(error.message).toContain("Nothing was written.");
    expect(error.input?.lines).toEqual([
      ".opum/tasks/tasks/T-1.json filter=secret diff=secret",
    ]);
    expect(existsSync(join(root, ".quest"))).toBe(true);
    expect(await exists(join(root, ".opum"))).toBe(false);
  },
);

posixTest("an exact line quotes a path that has a space", async () => {
  const { root } = await repo(
    {
      ".gitattributes":
        '".quest/tasks/T-1 file.json" filter=secret diff=secret\n',
      ".quest/tasks/T-1 file.json": TASK,
    },
    { filters: ["secret"] },
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(5);
  const error = JSON.parse(result.stderr) as {
    input?: { lines?: string[] };
  };
  expect(error.input?.lines).toEqual([
    '".opum/tasks/tasks/T-1 file.json" filter=secret diff=secret',
  ]);
});

posixTest("a rule that covers both folders is not refused", async () => {
  const { root } = await repo(
    { ".gitattributes": "**/tasks/*.json filter=secret diff=secret\n" },
    { filters: ["secret"] },
  );
  const result = await migrate(root);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(existsSync(join(root, ".quest"))).toBe(false);
  expect(git(root, ["show", ":.opum/tasks/tasks/T-1.json"])).toBe(rot13(TASK));
});

posixTest(
  ".gitattributes inside .quest moves with it and keeps the filter",
  async () => {
    const { root } = await repo(
      { ".quest/.gitattributes": "*.json filter=inner diff=inner\n" },
      { filters: ["inner"] },
    );
    const result = await migrate(root);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(join(root, ".quest"))).toBe(false);
    expect(existsSync(join(root, ".opum/tasks/.gitattributes"))).toBe(true);
    expect(git(root, ["show", ":.opum/tasks/tasks/T-1.json"])).toBe(
      rot13(TASK),
    );
  },
);

posixTest(
  "a workspace below the repository top names its own .gitattributes",
  async () => {
    const { root, repoRoot } = await repo(
      { ".gitattributes": ".quest/** filter=secret diff=secret\n" },
      { workspace: "sub", filters: ["secret"] },
    );
    const result = await migrate(root);
    expect(result.exitCode, result.stderr).toBe(5);
    const error = JSON.parse(result.stderr) as { message: string };
    expect(error.message).toContain("sub/.gitattributes");
    expect(error.message).toEndWith(
      "Add this line to sub/.gitattributes and commit it, then run migrate again: .opum/tasks/** filter=secret diff=secret",
    );
    expect(existsSync(join(root, ".quest"))).toBe(true);
    const line = ".opum/tasks/** filter=secret diff=secret\n";
    const attrs = join(root, ".gitattributes");
    await writeFile(attrs, `${await readFile(attrs, "utf8")}${line}`);
    git(repoRoot, ["add", "sub/.gitattributes"]);
    git(repoRoot, [
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      "cover moved folder",
    ]);
    const moved = await migrate(root);
    expect(moved.exitCode, moved.stderr).toBe(0);
    expect(git(repoRoot, ["show", ":sub/.opum/tasks/tasks/T-1.json"])).toBe(
      rot13(TASK),
    );
  },
);

posixTest(
  "a cut-off run refuses before printing git add and does not claim nothing was written",
  async () => {
    const { root } = await repo(
      { ".gitattributes": ".quest/** filter=secret diff=secret\n" },
      { filters: ["secret"] },
    );
    await mkdir(join(root, ".opum"), { recursive: true });
    await rename(join(root, ".quest"), join(root, ".opum", "tasks"));
    const before = git(root, ["status", "--porcelain"]);
    const result = await migrate(root);
    expect(result.exitCode, result.stderr).toBe(5);
    const error = JSON.parse(result.stderr) as {
      error_type: string;
      message: string;
    };
    expect(error.error_type).toBe("conflict");
    expect(error.message).not.toContain("Nothing was written");
    expect(error.message).not.toContain("Run: git");
    expect(error.message).toContain("secret");
    expect(error.message).toEndWith(
      "Add this line to .gitattributes and commit it, then run migrate again: .opum/tasks/** filter=secret diff=secret",
    );
    expect(git(root, ["status", "--porcelain"])).toBe(before);
    expect(existsSync(join(root, ".opum/tasks/tasks/T-1.json"))).toBe(true);
  },
);

posixTest(
  "a dry run refuses the lost filter in the same words, exit 5",
  async () => {
    const { root } = await repo(
      { ".gitattributes": ".quest/** filter=secret diff=secret\n" },
      { filters: ["secret"] },
    );
    const result = await migrate(root, "--dry-run");
    expect(result.exitCode, result.stderr).toBe(5);
    const error = JSON.parse(result.stderr) as { message: string };
    expect(error.message).toContain("Nothing was written.");
    expect(error.message).toEndWith(
      "Add this line to .gitattributes and commit it, then run migrate again: .opum/tasks/** filter=secret diff=secret",
    );
    expect(existsSync(join(root, ".quest"))).toBe(true);
  },
);

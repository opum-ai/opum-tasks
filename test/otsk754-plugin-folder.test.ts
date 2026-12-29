import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * OTSK-754: the plugin has its own folder, `plugin/`, and the marketplace
 * installs that folder alone.
 */

const ROOT = join(import.meta.dir, "..");
const CHECK = join(ROOT, "scripts", "check-plugin-folder.mjs");

const PLUGIN_FILES = [
  ".claude-plugin/plugin.json",
  "hooks/hooks.json",
  "hooks/quest.ts",
  "hooks/register.tsx",
  "skills/migrate-from-backlog/SKILL.md",
  "skills/tasks/SKILL.md",
  "types/index.d.ts",
];

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    { cwd },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());

  return result.stdout.toString();
}

const tracked = (...paths: string[]) =>
  git(ROOT, "ls-files", "--", ...paths)
    .split("\n")
    .filter(Boolean)
    .sort();

test("plugin/ holds exactly the plugin's files and the old places are empty", () => {
  expect(tracked("plugin")).toEqual(
    [...PLUGIN_FILES, "LICENSE"].map((file) => `plugin/${file}`).sort(),
  );
  expect(tracked(".claude-plugin", "hooks", "types", "skills")).toEqual([]);
});

test("the plugin's licence and version equal the package's", () => {
  const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
  expect(read("plugin/LICENSE")).toBe(read("LICENSE"));
  expect(JSON.parse(read("plugin/.claude-plugin/plugin.json")).version).toBe(
    JSON.parse(read("package.json")).version,
  );
});

const scratch: string[] = [];
afterAll(async () => {
  for (const path of scratch) await rm(path, { recursive: true, force: true });
});

async function put(repo: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), text);
}

/** A repository with a released root layout, then the moved one. */
async function fixture(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "otsk754-"));
  scratch.push(repo);
  git(repo, "init", "--quiet");
  for (const file of [...PLUGIN_FILES, "LICENSE"])
    await put(repo, file, `${file}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "released");
  git(repo, "tag", "v1.0.2");
  await mkdir(join(repo, "plugin"));
  for (const path of [".claude-plugin", "hooks", "skills", "types"])
    git(repo, "mv", path, `plugin/${path}`);
  await put(repo, "plugin/LICENSE", "LICENSE\n");

  return repo;
}

const moved = "plugin/.claude-plugin/plugin.json";
const cases: [string, (repo: string) => Promise<unknown>, string][] = [
  ["a changed file", (r) => put(r, moved, "other\n"), `differs: ${moved}`],
  ["an extra file", (r) => put(r, "plugin/extra", ""), "extra: plugin/extra"],
  [
    "a changed mode",
    (r) => chmod(join(r, moved), 0o755),
    `differs: ${moved} (100755`,
  ],
  [
    "a second copy at the old place",
    (r) => put(r, "hooks/quest.ts", "hooks/quest.ts\n"),
    "still at the old place: hooks/quest.ts",
  ],
  [
    "a missing file",
    (r) => rm(join(r, "plugin/hooks/quest.ts")),
    "missing: plugin/hooks/quest.ts",
  ],
];

function check(repo: string, commit: string) {
  const result = Bun.spawnSync(["node", CHECK, commit], { cwd: repo });

  return {
    code: result.exitCode,
    out: `${result.stdout}${result.stderr}`,
  };
}

function commitAll(repo: string): void {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "moved");
}

test("the byte check accepts an identical folder", async () => {
  const repo = await fixture();
  commitAll(repo);
  expect(check(repo, "HEAD")).toEqual({
    code: 0,
    out: "7 plugin files identical to v1.0.2, 1 LICENSE copy, nothing else\n",
  });
});

test.each(cases)("the byte check refuses %s", async (_, spoil, named) => {
  const repo = await fixture();
  await spoil(repo);
  commitAll(repo);
  const { code, out } = check(repo, "HEAD");
  expect(out).toContain(named);
  expect(code).toBe(1);
});

test("the byte check refuses a commit without the folder", async () => {
  const repo = await fixture();
  commitAll(repo);
  const { code, out } = check(repo, "v1.0.2");
  for (const file of PLUGIN_FILES)
    expect(out).toContain(`missing: plugin/${file}`);
  expect(code).toBe(1);
});

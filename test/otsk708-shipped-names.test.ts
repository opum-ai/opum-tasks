import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

// Built from two parts so this file does not match its own scan.
const forbiddenLogin = ["jdnew", "house"].join("");
const forbidden = [new RegExp(forbiddenLogin, "i"), /\/Volumes\/external/];

function filesUnder(path: string): string[] {
  const entries = readdirSync(path, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(child));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

const sources: { name: string; files: string[] }[] = [
  ...[".claude-plugin", "hooks", "types", "tests", "skills"].map((dir) => ({
    name: dir,
    files: filesUnder(join(root, dir)),
  })),
  { name: "README.md", files: [join(root, "README.md")] },
];

test("shipped files name no maintainer", () => {
  for (const source of sources) {
    expect(source.files.length).toBeGreaterThan(0);
  }

  const planted = `an edit by ${forbiddenLogin} from /Volumes/external/worktree`;
  expect(forbidden.map((pattern) => pattern.test(planted))).toEqual([
    true,
    true,
  ]);

  const hits: string[] = [];
  for (const source of sources) {
    for (const file of source.files) {
      const text = readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        if (pattern.test(text)) hits.push(`${file}: ${pattern}`);
      }
    }
  }
  expect(hits).toEqual([]);
});

test("the actor option has no default", () => {
  const manifest = JSON.parse(
    readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"),
  ) as { userConfig: { actor: Record<string, unknown> } };
  expect("default" in manifest.userConfig.actor).toBe(false);
});

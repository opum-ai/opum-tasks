import { expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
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

/**
 * The text of `file`, or null when it is binary.
 *
 * The platform packages ship compiled binaries; only text files are scanned,
 * and the first block is enough to tell the two apart.
 */
function textOf(file: string): string | null {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(4096);
    const count = readSync(fd, head, 0, head.length, 0);
    if (head.subarray(0, count).includes(0)) return null;
  } finally {
    closeSync(fd);
  }

  return readFileSync(file, "utf8");
}

/**
 * What npm packs from one package directory: the manifest's `files` entries
 * plus the files npm always includes (the manifest, LICENSE and README.md when
 * present). A declared entry that is absent is recorded rather than skipped, so
 * a package whose `files` list names a file it does not hold fails this test.
 */
const missingPacked: string[] = [];

function packedFiles(packageDirectory: string): string[] {
  const manifest = JSON.parse(
    readFileSync(join(packageDirectory, "package.json"), "utf8"),
  ) as { files?: unknown };
  const declared = Array.isArray(manifest.files)
    ? manifest.files.map(String)
    : [];
  const files: string[] = [];
  const add = (entry: string): boolean => {
    const path = join(packageDirectory, entry);
    if (!existsSync(path)) return false;
    if (statSync(path).isDirectory()) files.push(...filesUnder(path));
    else files.push(path);

    return true;
  };
  if (!add("package.json")) {
    missingPacked.push(`${packageDirectory}: package.json is missing`);
  }
  for (const entry of new Set(declared)) {
    if (!add(entry)) {
      missingPacked.push(
        `${packageDirectory}: declared packed file ${entry} is missing`,
      );
    }
  }
  for (const name of ["LICENSE", "README.md"]) add(name);

  return files;
}

const npmRoot = join(root, "npm");
const packageDirectories = [
  { name: "package.json", path: root },
  ...readdirSync(npmRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: `npm/${entry.name}/package.json`,
      path: join(npmRoot, entry.name),
    })),
];

const pluginFiles = [".claude-plugin", "hooks", "types", "tests", "skills"];

const sources: { name: string; files: string[] }[] = [
  ...packageDirectories.map((directory) => ({
    name: directory.name,
    files: packedFiles(directory.path),
  })),
  ...pluginFiles.map((directory) => ({
    name: directory,
    files: filesUnder(join(root, directory)),
  })),
  { name: "README.md", files: [join(root, "README.md")] },
];

test("shipped files name no maintainer", () => {
  expect(
    missingPacked,
    `a declared packed file is missing:\n${missingPacked.join("\n")}`,
  ).toEqual([]);
  for (const source of sources) {
    expect(source.files.length, source.name).toBeGreaterThan(0);
  }

  const files = [...new Set(sources.flatMap((source) => source.files))];
  expect(files.length, "the shipped file list is empty").toBeGreaterThan(0);
  const textFiles = files.flatMap((file) => {
    const text = textOf(file);
    return text === null ? [] : [{ file, text }];
  });
  expect(textFiles.length, "no text files in the shipped list").toBeGreaterThan(
    0,
  );

  const planted = `an edit by ${forbiddenLogin} from /Volumes/external/worktree`;
  expect(forbidden.map((pattern) => pattern.test(planted))).toEqual([
    true,
    true,
  ]);

  const hits: string[] = [];
  for (const { file, text } of textFiles) {
    for (const pattern of forbidden) {
      if (pattern.test(text)) hits.push(`${file}: ${pattern}`);
    }
  }
  expect(
    hits,
    `shipped files name the maintainer:\n${hits.join("\n")}`,
  ).toEqual([]);
});

test("the actor option has no default", () => {
  const manifest = JSON.parse(
    readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"),
  ) as { userConfig: { actor: Record<string, unknown> } };
  expect("default" in manifest.userConfig.actor).toBe(false);
});

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFileList,
  pack,
  readStub,
  STUB_DIRECTORIES,
  type Stub,
} from "../scripts/pack-first-publication-stubs.mjs";

/**
 * Fleet finding 9: pack() runs a real host `npm pack`, which inherits the
 * environment, and nothing in this file names npm, so a string sweep misses
 * it. Point the child npm at a cache under tmpdir rather than ~/.npm, and put
 * the environment back afterwards.
 */
const npmCache = mkdtempSync(join(tmpdir(), "otsk605-npm-cache-"));
const priorNpmCache = process.env.npm_config_cache;
const priorNotifier = process.env.npm_config_update_notifier;
process.env.npm_config_cache = npmCache;
process.env.npm_config_update_notifier = "false";
afterAll(async () => {
  if (priorNpmCache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = priorNpmCache;
  if (priorNotifier === undefined)
    delete process.env.npm_config_update_notifier;
  else process.env.npm_config_update_notifier = priorNotifier;
  await rm(npmCache, { recursive: true, force: true });
});

/**
 * OTSK-605, from the Opus security review of opum-ai/opum-tasks#28 (F2): the
 * packer must refuse a stub that carries a lifecycle `scripts` hook or a file
 * the reservation does not name, so the hash it prints describes the reviewed
 * bytes and nothing else. The control cases below go RED on purpose; the
 * committed stubs must stay GREEN.
 */

/** Writes one fixture stub root and returns it. */
async function fixtureRoot(
  directory: string,
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opum-tasks-stub-fixture-"));
  await mkdir(join(root, directory), { recursive: true });
  for (const [name, contents] of Object.entries(files))
    await writeFile(join(root, directory, name), contents);
  return root;
}

const PLATFORM_MANIFEST = JSON.stringify({
  name: "@opum-ai/tasks-linux-x64",
  version: "0.0.0",
});

test("the committed stubs pass the reservation checks and pack to exactly their expected files", async () => {
  const destination = await mkdtemp(join(tmpdir(), "opum-tasks-stub-green-"));
  try {
    for (const directory of STUB_DIRECTORIES) {
      const stub = await readStub(directory);
      const packed = await pack(stub, destination);
      expect([...packed.files].sort()).toEqual([...stub.expectedFiles].sort());
      expect(packed.integrity.startsWith("sha512-")).toBe(true);
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}, 180_000);

test("a stub declaring a lifecycle script is refused before anything is packed", async () => {
  const root = await fixtureRoot("tasks-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/tasks-linux-x64",
      version: "0.0.0",
      scripts: { postinstall: "echo not-a-stub" },
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(
      readStub("tasks-linux-x64", { stubRoot: root }),
    ).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty scripts object is refused too: the key itself is the defect", async () => {
  const root = await fixtureRoot("tasks-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/tasks-linux-x64",
      version: "0.0.0",
      scripts: {},
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(
      readStub("tasks-linux-x64", { stubRoot: root }),
    ).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a stub carrying an extra file is refused when it is packed", async () => {
  const root = await fixtureRoot("tasks-linux-x64", {
    "package.json": PLATFORM_MANIFEST,
    "README.md": "# fixture\n",
    "extra.txt": "must not ship\n",
  });
  const destination = await mkdtemp(join(tmpdir(), "opum-tasks-stub-red-"));
  try {
    const stub = await readStub("tasks-linux-x64", { stubRoot: root });
    await expect(pack(stub, destination)).rejects.toThrow(/expected exactly/);
  } finally {
    await rm(destination, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("the file-list assertion names the file it did not expect", () => {
  const stub: Stub = {
    directory: "tasks-linux-x64",
    path: "/fixture",
    name: "@opum-ai/tasks-linux-x64",
    version: "0.0.0",
    notice: "not released yet",
    expectedFiles: ["README.md", "package.json"],
  };
  expect(() =>
    assertFileList(stub, ["README.md", "package.json", "extra.txt"]),
  ).toThrow(/extra\.txt/);
});

/**
 * OTSK-675 (the opum-tasks counterpart of OCTX-925): pin the stub packer's
 * spawn set. The packer prints the operator's publish commands; it spawns only
 * the one `npm pack` in pack(). A future edit that adds a publish or another
 * shell-out must fail here, not pass silently.
 *
 * Comments are stripped before scanning, so prose about spawning -- the
 * "only npm process" note and the deliberate "no npm --version spawn" comment
 * -- is not itself a spawn. The block-comment strip is anchored to line
 * starts: an unanchored strip eats from a `/*` inside a string through the
 * next block-comment closer and hides real code (OTSK-672 B1).
 */
const repo = join(import.meta.dir, "..");
const PACKER = join(repo, "scripts", "pack-first-publication-stubs.mjs");

const executableSource = (source: string) =>
  source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const CHILD_PROCESS_IMPORT =
  /import\s*\{\s*execFile as execFileCallback\s*\}\s*from\s*["']node:child_process["']/;
const PROMISIFIED_EXECFILE =
  /const\s+execFile\s*=\s*promisify\(\s*execFileCallback\s*\)/;
const ALLOWED_PACK_CALL =
  /execFile\(\s*["']npm["'],\s*\[\s*["']pack["'],\s*["']--pack-destination["'],\s*destination,\s*["']--ignore-scripts["'],\s*["']--json["'],?\s*\]\s*,\s*\{[^}]*\bcwd:\s*stub\.path\b/s;
const FORBIDDEN_SPAWN =
  /\b(?:spawn|spawnSync|exec|execSync|execFileSync|fork)\b/g;
const PUBLISH_LITERAL = /(?:"publish"|'publish'|`publish`)/g;

/**
 * Every problem with one packer source; an empty list means the spawn set is
 * the pinned one. Each assertion is named separately so a mutant of the check
 * reddens only the cases it owns.
 */
function spawnPinProblems(source: string): string[] {
  const code = executableSource(source);
  const count = (pattern: RegExp) => code.match(pattern)?.length ?? 0;
  const problems: string[] = [];

  const childProcess = count(/["'](?:node:)?child_process["']/g);
  if (childProcess !== 1)
    problems.push(
      `expected exactly one child_process module reference, found ${childProcess}`,
    );
  if (!CHILD_PROCESS_IMPORT.test(code))
    problems.push(
      'the only child_process import must be `import { execFile as execFileCallback } from "node:child_process"`',
    );
  if (count(/\bpromisify\s*\(/g) !== 1 || !PROMISIFIED_EXECFILE.test(code))
    problems.push(
      "expected exactly one promisify, of execFileCallback into execFile",
    );

  const execFileCalls = count(/\bexecFile\s*\(/g);
  if (execFileCalls !== 1)
    problems.push(`expected exactly one execFile call, found ${execFileCalls}`);
  if (!ALLOWED_PACK_CALL.test(code))
    problems.push(
      'the one execFile call must be execFile("npm", ["pack", "--pack-destination", destination, "--ignore-scripts", "--json"], { cwd: stub.path, ... })',
    );
  if (/\bshell\s*:/.test(code))
    problems.push("the packer must not pass a shell option");

  const forbidden = [...new Set(code.match(FORBIDDEN_SPAWN) ?? [])].sort();
  if (forbidden.length > 0)
    problems.push(`forbidden spawn surface: ${forbidden.join(", ")}`);

  const publishArgs = count(/\bpublishArgs\s*\(/g);
  if (publishArgs !== 2)
    problems.push(
      `expected exactly two publishArgs( occurrences (definition and one printed-command caller), found ${publishArgs}`,
    );
  const publishLiterals = count(PUBLISH_LITERAL);
  if (publishLiterals !== 1)
    problems.push(
      `expected exactly one "publish" argv literal (inside publishArgs), found ${publishLiterals}`,
    );

  return problems;
}

test("OTSK-675: the stub packer's spawn set is pinned to one npm pack execFile, two publishArgs( occurrences and one child_process import", async () => {
  const source = await readFile(PACKER, "utf8");
  const code = executableSource(source);
  // Positive controls: the real script was read, comments were stripped, and
  // the tokens this pin counts are present in the stripped code.
  expect(code).toContain("import { execFile as execFileCallback }");
  expect(code).toContain("const execFile = promisify(execFileCallback)");
  expect(code).toMatch(/\bexecFile\s*\(/);
  expect(code).toContain("publishArgs(");
  expect(source).toContain("No npm spawn for the version");
  expect(code).not.toMatch(/\bspawn\b/);
  expect(spawnPinProblems(source)).toEqual([]);
});

test("OTSK-675: the spawn pin fails closed on an empty or unrelated source", () => {
  for (const source of ["", "export const unrelated = 1;\n"]) {
    const problems = spawnPinProblems(source);
    expect(problems.length, JSON.stringify(source)).toBeGreaterThan(0);
    expect(problems.join("\n"), JSON.stringify(source)).toMatch(
      /expected exactly one execFile call, found 0/,
    );
  }
});

test("OTSK-675: every added spawn surface, changed argv or extra publishArgs call is refused with its own named violation", async () => {
  const source = await readFile(PACKER, "utf8");
  const importLine =
    'import { execFile as execFileCallback } from "node:child_process";';
  const cases: Array<[string, string, RegExp]> = [
    [
      "a second execFile call",
      `${source}\nconst extra = execFile("npm", ["pack"]);\n`,
      /expected exactly one execFile call, found 2/,
    ],
    [
      "a spawn import beside the allowed one",
      source.replace(
        importLine,
        'import { execFile as execFileCallback, spawn } from "node:child_process";',
      ),
      /forbidden spawn surface: spawn/,
    ],
    [
      "a Bun.spawn call",
      `${source}\nconst bunChild = Bun.spawn(["npm", "publish"]);\n`,
      /forbidden spawn surface: spawn/,
    ],
    [
      "a changed executable",
      source.replace(
        'await execFile(\n    "npm",',
        'await execFile(\n    "node",',
      ),
      /the one execFile call must be execFile\("npm"/,
    ],
    [
      "a changed argv",
      source.replace(
        '["pack", "--pack-destination", destination, "--ignore-scripts", "--json"]',
        '["publish", "--pack-destination", destination, "--ignore-scripts", "--json"]',
      ),
      /the one execFile call must be execFile\("npm"/,
    ],
    [
      "a shell option",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024, shell: true }",
      ),
      /must not pass a shell option/,
    ],
    [
      "a third publishArgs( occurrence",
      source.replace(
        "publishArgs(entry.tarball)",
        "publishArgs(entry.tarball), publishArgs(entry.tarball)",
      ),
      /expected exactly two publishArgs\( occurrences .* found 3/,
    ],
    [
      "a second publish literal",
      `${source}\nconst inlinePublish = ["publish", "inline"];\n`,
      /expected exactly one "publish" argv literal \(inside publishArgs\), found 2/,
    ],
  ];
  for (const name of ["spawnSync", "exec", "execSync", "execFileSync", "fork"])
    cases.push([
      `an imported ${name} spawn surface`,
      source.replace(
        importLine,
        `import { ${name} } from "node:child_process";\n${importLine}`,
      ),
      new RegExp(`forbidden spawn surface: ${name}`),
    ]);
  for (const [label, mutated, expected] of cases) {
    expect(mutated, label).not.toBe(source);
    const problems = spawnPinProblems(mutated);
    expect(problems.length, label).toBeGreaterThan(0);
    expect(problems.join("\n"), label).toMatch(expected);
  }
});

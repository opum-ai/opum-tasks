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
 *
 * Scope note (review N1): this pins the packer's import line, not the local
 * modules' own exports. A top-level spawn, or a getter on REGISTRY_PINS /
 * REQUIRED_PLATFORMS inside scripts/qualification/*.mjs, would run when the
 * packer imports it and is invisible here. Neither module has a top-level
 * spawn today (native-execution-receipt.mjs:584 only runs main when argv[1] is
 * that file's real path).
 *
 * Known false positives (review N4) fail closed and must not be "fixed" by
 * deleting a check: a printed "# Paste these into a shell" or a trailing
 * `// shell-quoted` comment trips \bshell\b (only line-start comments are
 * stripped); a bare `exec` inside a string still flags because only `.exec`
 * is exempt; a bare `require`; and a printed `from '...'` is counted as an
 * import source by IMPORT_SOURCE.
 */
const repo = join(import.meta.dir, "..");
const PACKER = join(repo, "scripts", "pack-first-publication-stubs.mjs");

const executableSource = (source: string) =>
  source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const CHILD_PROCESS_IMPORT =
  /import\s*\{\s*execFile as execFileCallback\s*\}\s*from\s*["'`]node:child_process["'`]/;
const PROMISIFIED_EXECFILE =
  /const\s+execFile\s*=\s*promisify\(\s*execFileCallback\s*\)/;
const ALLOWED_PACK_CALL =
  /execFile\(\s*["']npm["'],\s*\[\s*["']pack["'],\s*["']--pack-destination["'],\s*destination,\s*["']--ignore-scripts["'],\s*["']--json["'],?\s*\]\s*,\s*(\{[^{}]*\bcwd:\s*stub\.path\b[^{}]*\})\s*,?\s*\)/s;
const FORBIDDEN_SPAWN =
  /\b(?:spawn|spawnSync|execSync|execFileSync|fork|execve)\b|(?<!\.)\bexec\b/g;
const PUBLISH_LITERAL = /(?:"publish"|'publish'|`publish`)/g;
const IMPORT_SOURCE =
  /\bfrom\s*["'`]([^"'`]+)["'`]|\bimport\s*["'`]([^"'`]+)["'`]/g;

const EXPECTED_IMPORT_SOURCES = [
  "node:child_process",
  "node:crypto",
  "node:fs",
  "node:fs/promises",
  "node:os",
  "node:path",
  "node:url",
  "node:util",
  "./qualification/native-execution-receipt.mjs",
  "./qualification/registry-visibility.mjs",
];

/**
 * B2: the packer imports two local modules that themselves spawn processes
 * (native-execution-receipt.mjs exports verifyPublished/verifyCommitted and
 * registry-visibility.mjs exports readStageList). Each import must name only
 * the one pure constant the packer uses, so a new named import fails here.
 */
const LOCAL_MODULE_NAMED_IMPORTS = [
  {
    source: "./qualification/native-execution-receipt.mjs",
    name: "REQUIRED_PLATFORMS",
  },
  {
    source: "./qualification/registry-visibility.mjs",
    name: "REGISTRY_PINS",
  },
];

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every problem with one packer source; an empty list means the spawn set is
 * the pinned one. Each assertion is named separately so a mutant of the check
 * reddens only the cases it owns.
 */
function spawnPinProblems(source: string): string[] {
  const code = executableSource(source);
  const count = (pattern: RegExp) => code.match(pattern)?.length ?? 0;
  const problems: string[] = [];

  const childProcess = count(/["'`](?:node:)?child_process["'`]/g);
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
  // B1: the callback binding is already in scope, and `execFile` can be
  // aliased or handed `.call`. Pin how often each identifier appears so a
  // second spawn cannot ride a binding without a new `execFile(` call.
  const execFileCallbackMentions = count(/\bexecFileCallback\b/g);
  if (execFileCallbackMentions !== 2)
    problems.push(
      `expected exactly two execFileCallback occurrences (import and promisify), found ${execFileCallbackMentions}`,
    );
  const execFileMentions = count(/\bexecFile\b/g);
  if (execFileMentions !== 3)
    problems.push(
      `expected exactly three execFile occurrences (import name, promisify binding, the one call), found ${execFileMentions}`,
    );

  const packCall = ALLOWED_PACK_CALL.exec(code);
  if (packCall === null)
    problems.push(
      'the one execFile call must be execFile("npm", ["pack", "--pack-destination", destination, "--ignore-scripts", "--json"], { cwd: stub.path, ... })',
    );
  else {
    if (packCall[1].includes("..."))
      problems.push(
        "the execFile options object must not spread (...); a spread can carry a shell option",
      );
    if (/\benv\b/.test(packCall[1]))
      problems.push(
        "the execFile options object must not carry an env key (it can carry NODE_OPTIONS or PATH)",
      );
  }
  const shellMentions = count(/\bshell\b/g);
  if (shellMentions !== 0)
    problems.push(
      `the packer must not reference shell (found ${shellMentions} occurrence(s))`,
    );

  const forbidden = [...new Set(code.match(FORBIDDEN_SPAWN) ?? [])].sort();
  if (forbidden.length > 0)
    problems.push(`forbidden spawn surface: ${forbidden.join(", ")}`);

  const bunMentions = count(/\bBun\b/g);
  if (bunMentions !== 0)
    problems.push(
      `forbidden Bun reference (found ${bunMentions} occurrence(s))`,
    );

  const dynamicImports = count(/\bimport\s*\(/g);
  if (dynamicImports !== 0)
    problems.push(
      `forbidden dynamic import(...) (found ${dynamicImports} occurrence(s))`,
    );
  const requireMentions = count(/\brequire\b/g);
  if (requireMentions !== 0)
    problems.push(`forbidden require (found ${requireMentions} occurrence(s))`);
  const createRequireMentions = count(/\bcreateRequire\b/g);
  if (createRequireMentions !== 0)
    problems.push(
      `forbidden createRequire (found ${createRequireMentions} occurrence(s))`,
    );

  const importSources = [...code.matchAll(IMPORT_SOURCE)].map(
    (match) => match[1] ?? match[2],
  );
  const actualSources = [...importSources].sort();
  const expectedSources = [...EXPECTED_IMPORT_SOURCES].sort();
  if (JSON.stringify(actualSources) !== JSON.stringify(expectedSources))
    problems.push(
      `import sources are ${JSON.stringify(actualSources)}, expected exactly ${JSON.stringify(expectedSources)}`,
    );
  for (const local of LOCAL_MODULE_NAMED_IMPORTS) {
    const exactLocalImport = new RegExp(
      `import\\s*\\{\\s*${local.name}\\s*,?\\s*\\}\\s*from\\s*["'\`]${escapeRegExp(local.source)}["'\`]`,
    );
    if (!exactLocalImport.test(code))
      problems.push(
        `import from ${local.source} must be exactly { ${local.name} } (only the pinned named import)`,
      );
  }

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
  // the identifiers and tokens this pin counts are present in the code.
  expect(code).toContain("import { execFile as execFileCallback }");
  expect(code).toContain("const execFile = promisify(execFileCallback)");
  expect(code).toMatch(/\bexecFile\s*\(/);
  expect(code).toContain("publishArgs(");
  expect((code.match(/\bexecFileCallback\b/g) ?? []).length).toBe(2);
  expect((code.match(/\bexecFile\b/g) ?? []).length).toBe(3);
  expect(code).not.toMatch(/\bshell\b/);
  expect(code).toContain("./qualification/native-execution-receipt.mjs");
  expect(code).toContain("./qualification/registry-visibility.mjs");
  expect(source).toContain("No npm spawn for the version");
  expect(code).not.toMatch(/\bspawn\b/);
  expect(spawnPinProblems(source)).toEqual([]);
});

test("OTSK-675: a RegExp.prototype.exec call is not mistaken for a spawn surface", async () => {
  const source = await readFile(PACKER, "utf8");
  const withRegExpExec = `${source}\nconst matched = /x/.exec("x");\n`;
  expect(spawnPinProblems(withRegExpExec)).toEqual([]);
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
  const receiptImport =
    'import { REQUIRED_PLATFORMS } from "./qualification/native-execution-receipt.mjs";';
  const registryImport =
    'import { REGISTRY_PINS } from "./qualification/registry-visibility.mjs";';
  const cases: Array<[string, string, RegExp]> = [
    [
      "a second execFile call",
      `${source}\nconst extra = execFile("npm", ["pack"]);\n`,
      /expected exactly one execFile call, found 2/,
    ],
    [
      "an execFileCallback call",
      `${source}\nexecFileCallback("npm", ["view", "x"], () => {});\n`,
      /expected exactly two execFileCallback occurrences .* found 3/,
    ],
    [
      "an execFile.call invocation",
      `${source}\nexecFile.call(null, "npm", ["view", "x"], () => {});\n`,
      /expected exactly three execFile occurrences .* found 4/,
    ],
    [
      "an alias of execFile",
      `${source}\nconst run = execFile;\nrun("npm", ["view", "x"], () => {});\n`,
      /expected exactly three execFile occurrences .* found 4/,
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
      "a Bun.$ template call",
      source + "\nconst bunOut = Bun.$`npm publish ${tarball}`;\n",
      /forbidden Bun reference/,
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
      /must not reference shell/,
    ],
    [
      "a shorthand shell property",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ cwd: stub.path, shell }",
      ),
      /must not reference shell/,
    ],
    [
      "a spread options object",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ cwd: stub.path, ...opts }",
      ),
      /must not spread/,
    ],
    [
      "cwd removed from the options object",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ maxBuffer: 8 * 1024 * 1024 }",
      ),
      /the one execFile call must be/,
    ],
    [
      "a different cwd in the options object",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ cwd: root, maxBuffer: 8 * 1024 * 1024 }",
      ),
      /the one execFile call must be/,
    ],
    [
      "an env key in the options object",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ cwd: stub.path, env: process.env }",
      ),
      /must not carry an env key/,
    ],
    [
      "a shorthand env in the options object",
      source.replace(
        "{ cwd: stub.path, maxBuffer: 8 * 1024 * 1024 }",
        "{ cwd: stub.path, env }",
      ),
      /must not carry an env key/,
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
    [
      "a backtick dynamic import",
      source + "\nconst cp = await import(`node:child_process`);\n",
      /forbidden dynamic import/,
    ],
    [
      "a require call",
      source + '\nconst cp = require("node:child_process");\n',
      /forbidden require/,
    ],
    [
      "a createRequire call",
      source +
        '\nconst cp = createRequire(import.meta.url)("node:child_process");\n',
      /forbidden createRequire/,
    ],
    [
      "a process.execve call",
      `${source}\nprocess.execve("/usr/bin/npm", ["npm", "dist-tag", "add", "x@0.0.0", "latest"]);\n`,
      /forbidden spawn surface: execve/,
    ],
    [
      "a dynamic destructure of child_process",
      `${source}\nconst { execFile: run } = await import("node:child_process");\n`,
      /expected exactly one child_process module reference, found 2/,
    ],
    [
      "a promisify of something else",
      source.replace(
        "const execFile = promisify(execFileCallback);",
        "const execFile = promisify(execFileCallback.bind(null));",
      ),
      /expected exactly one promisify, of execFileCallback into execFile/,
    ],
    [
      "an irregular child_process import shape",
      source.replace(
        importLine,
        'import { execFile as execFileCallback, } from "node:child_process";',
      ),
      /the only child_process import must be/,
    ],
    [
      "a readStageList import from registry-visibility",
      `${source.replace(
        registryImport,
        'import { REGISTRY_PINS, readStageList } from "./qualification/registry-visibility.mjs";',
      )}\nconst stages = readStageList();\n`,
      /must be exactly \{ REGISTRY_PINS \}/,
    ],
    [
      "a verifyPublished import from native-execution-receipt",
      `${source.replace(
        receiptImport,
        'import { REQUIRED_PLATFORMS, verifyPublished } from "./qualification/native-execution-receipt.mjs";',
      )}\nconst verified = verifyPublished();\n`,
      /must be exactly \{ REQUIRED_PLATFORMS \}/,
    ],
    [
      "a new import source",
      `${source}\nimport "./extra.mjs";\n`,
      /import sources are/,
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

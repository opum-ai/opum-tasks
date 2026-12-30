import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import {
  FOLDER_GONE,
  findProgram,
  type LookupPlace,
  planStart,
  type StartEnvironment,
  startFolderGone,
  startRefusal,
} from "../src/ports/process/start-program.ts";

/**
 * Where helper programs are looked up, case by case. Every folder here is made up below the
 * temporary folder: a home, projects and folders outside them.
 */

const windows = process.platform === "win32";
const posixTest = test.skipIf(windows);
const windowsTest = test.skipIf(!windows);
const macTest = test.skipIf(process.platform !== "darwin");

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tree() {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-lookup-"));
  made.push(base);
  const dir = (...parts: string[]): string => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const home = dir("users", "me");
  const project = dir("users", "me", "work", "project");
  mkdirSync(join(project, ".git"));
  return { base, dir, home, project, outside: dir("tools") };
}
type Tree = ReturnType<typeof tree>;

/** A program that prints its PATH, the kept PATH and its arguments. */
function program(folder: string, name: string): string {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(
    path,
    '#!/bin/sh\nprintf \'%s\\n\' "$PATH" "${OPUM_ORIGINAL_PATH-unset}" "$@"\n',
  );
  chmodSync(path, 0o755);
  return path;
}

const at = (made: Tree, startFolder = made.project): LookupPlace => ({
  startFolder,
  home: made.home,
});

const pathOf = (...entries: string[]): StartEnvironment => ({
  PATH: entries.join(delimiter),
});

const find = (
  name: string,
  env: StartEnvironment,
  place: LookupPlace,
): string | null => findProgram(name, env, process.platform, place);

/** The message of a start that does not happen, or null. */
function refused(
  name: string,
  env: StartEnvironment,
  place: LookupPlace,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    planStart(name, [], env, { ...place, platform });
    return null;
  } catch (error) {
    return startRefusal(error);
  }
}

/** A link at `path`, with its folder. */
function link(target: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

function refusal(name: string, folder: string): string {
  return `${name} was found only in ${folder}, and Opum doesn't start programs from there; install ${name} globally.`;
}

function contextRefusal(name: string, folder: string): string {
  return `${name} was found only in ${folder}, and Opum doesn't start programs from there; install it globally with npm install -g @opum-ai/context, or run it with npx @opum-ai/context.`;
}

/** The Opum Context package in `modules`, with its command. */
function contextPackage(modules: string, name = "@opum-ai/context"): string {
  const root = join(modules, "@opum-ai", "context");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, bin: { "opum-context": "bin/start.cjs" } }),
  );
  const script = join(root, "bin", "start.cjs");
  writeFileSync(script, "#!/bin/sh\nprintf 'made up'\n");
  chmodSync(script, 0o755);
  return script;
}

/** This program's own binary, as a platform package in `modules`. */
function ownBinary(modules: string): string {
  return program(
    join(modules, "@opum-ai", "tasks-made-up", "bin"),
    "opum-tasks",
  );
}

/** Runs `body` with these variables, then puts the old ones back. */
function withEnv(values: StartEnvironment, body: () => void): void {
  const saved = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, values);
  try {
    body();
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

posixTest("1: program in the project root, bin, .bin", () => {
  const made = tree();
  for (const folder of [".", "bin", ".bin", "node_modules/.bin"]) {
    const path = join(made.project, folder);
    program(path, "git");
    expect(find("git", pathOf(path), at(made))).toBeNull();
    expect(refused("git", pathOf(path), at(made))).toBe(refusal("git", path));
  }
});

posixTest("2: empty, . and relative PATH entries", () => {
  const made = tree();
  program(made.outside, "git");
  const env = pathOf("", ".", relative(process.cwd(), made.outside));
  expect(find("git", env, at(made))).toBeNull();
  expect(refused("git", env, at(made))).toBeNull();
  expect(planStart(process.execPath, [], env, at(made)).env.PATH).toBe("");
});

posixTest("3: outside folder that links into the project", () => {
  const made = tree();
  program(join(made.project, "bin"), "git");
  const linked = link(join(made.project, "bin"), join(made.outside, "link"));
  expect(find("git", pathOf(linked), at(made))).toBeNull();
});

posixTest("4: outside link to a file in the project", () => {
  const made = tree();
  symlinkSync(program(made.project, "git"), join(made.outside, "git"));
  expect(find("git", pathOf(made.outside), at(made))).toBeNull();
});

posixTest("5: same program outside starts, arguments intact", () => {
  const made = tree();
  program(made.project, "git");
  const file = program(made.outside, "git");
  const env = pathOf(made.project, made.outside);
  const plan = planStart("git", ["a b", "c&d", ""], env, at(made));
  expect(plan.argv).toEqual([file, "a b", "c&d", ""]);
  const result = spawnSync(file, plan.argv.slice(1), {
    env: plan.env,
    encoding: "utf8",
  });
  expect(result.stdout.split("\n").slice(2, 5)).toEqual(["a b", "c&d", ""]);
});

posixTest("6: started in a subfolder, .git as folder and as file", () => {
  for (const kind of ["folder", "file"]) {
    const made = tree();
    if (kind === "file") {
      rmSync(join(made.project, ".git"), { recursive: true });
      writeFileSync(join(made.project, ".git"), "gitdir: elsewhere\n");
    }
    const bin = join(made.project, "bin");
    program(bin, "git");
    const below = join(made.project, "src", "deep");
    mkdirSync(below, { recursive: true });
    const hit = find("git", pathOf(bin), at(made, below));
    expect({ kind, hit }).toEqual({ kind, hit: null });
  }
});

posixTest("7: .git in home or above is not the project", () => {
  for (const where of ["home", "above"]) {
    const made = tree();
    mkdirSync(join(where === "home" ? made.home : dirname(made.home), ".git"));
    const start = made.dir("users", "me", "notes");
    const file = program(join(made.home, "bin"), "git");
    const hit = find("git", pathOf(dirname(file)), at(made, start));
    expect({ where, hit }).toEqual({ where, hit: file });
  }
});

posixTest(
  "8: started in home, and in /: git and npm from the usual places are found, a program lying directly in the folder is not",
  () => {
    const made = tree();
    const nvm = join(made.home, ".nvm", "versions", "node", "v22", "bin");
    const npm = program(nvm, "npm");
    const git = program(made.outside, "git");
    program(made.home, "gh");
    const env = pathOf(made.home, nvm, made.outside);
    for (const start of [made.home, "/"]) {
      expect(find("npm", env, at(made, start))).toBe(npm);
      expect(find("git", env, at(made, start))).toBe(git);
    }
    expect(find("gh", env, at(made, made.home))).toBeNull();
    const fromRoot = planStart(
      "git",
      [],
      pathOf("/", made.outside),
      at(made, "/"),
    );
    expect(fromRoot.env.PATH).toBe(made.outside);

    // Above home: the folder itself stays out, the folders below it do not.
    const above = dirname(made.home);
    program(above, "claude");
    const fromAbove = at(made, above);
    expect(find("claude", pathOf(above, nvm), fromAbove)).toBeNull();
    expect(find("npm", pathOf(above, nvm), fromAbove)).toBe(npm);
  },
);

posixTest("9: .bin above the start folder, with and without .git", () => {
  for (const git of [true, false]) {
    const made = tree();
    if (!git) rmSync(join(made.project, ".git"), { recursive: true });
    const bin = join(dirname(made.project), "node_modules", ".bin");
    program(bin, "git");
    const hit = find("git", pathOf(bin), at(made));
    expect({ git, hit }).toEqual({ git, hit: null });
  }
});

posixTest("10: global link to a file in a node_modules above starts", () => {
  const made = tree();
  const script = program(
    join(made.home, "node_modules", "npm", "bin"),
    "npm-cli.js",
  );
  const linked = link(script, join(made.outside, "npm"));
  expect(find("npm", pathOf(made.outside), at(made))).toBe(linked);
});

macTest("11: other letter case", () => {
  const made = tree();
  program(join(made.project, "bin"), "git");
  const spelled = join(dirname(made.project), "PROJECT", "bin");
  expect(find("git", pathOf(spelled), at(made))).toBeNull();
});

posixTest("12: child's PATH is cleaned", () => {
  const made = tree();
  program(made.outside, "git");
  mkdirSync(join(made.project, "bin"));
  const env = pathOf(join(made.project, "bin"), "relative", made.outside);
  const plan = planStart("git", ["rev-parse", "HEAD"], env, at(made));
  expect(plan.env.PATH).toBe(made.outside);
});

/** Each git command this program runs that can run a hook, and each that cannot. */
const WITH_HOOKS = [
  "push",
  "update-ref",
  "fetch",
  "read-tree",
  "update-index",
  "write-tree",
  "add",
  "status",
  "diff",
  "ls-files",
  "check-ignore",
  "commit",
  "merge",
  "checkout",
];
const WITHOUT_HOOKS = [
  "cat-file",
  "commit-tree",
  "config",
  "for-each-ref",
  "hash-object",
  "log",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "merge-tree",
  "remote",
  "rev-list",
  "rev-parse",
  "show",
  "symbolic-ref",
  "worktree",
];

posixTest(
  "13: a git command that can run a hook gets the user's folders, those outside the project first",
  () => {
    const made = tree();
    const file = program(made.outside, "git");
    program(made.outside, "lore");
    program(made.outside, "gh");
    const received = [join(made.project, "bin"), made.outside].join(delimiter);
    mkdirSync(join(made.project, "bin"));
    const childPath = (command: string, env: StartEnvironment) => {
      const plan = planStart(
        "git",
        ["-C", made.project, command],
        env,
        at(made),
      );
      expect(plan.argv[0]).toBe(file);
      expect(plan.env.OPUM_ORIGINAL_PATH).toBeUndefined();
      return plan.env.PATH;
    };
    const forHooks = [made.outside, join(made.project, "bin")].join(delimiter);
    for (const command of WITH_HOOKS)
      expect({ command, path: childPath(command, { PATH: received }) }).toEqual(
        { command, path: forHooks },
      );
    for (const command of WITHOUT_HOOKS)
      expect({ command, path: childPath(command, { PATH: received }) }).toEqual(
        { command, path: made.outside },
      );

    // Handed on by an earlier program, the kept PATH adds its folders for hooks.
    const kept = { PATH: made.outside, OPUM_ORIGINAL_PATH: received };
    expect(childPath("push", kept)).toBe(forHooks);
    expect(childPath("rev-parse", kept)).toBe(made.outside);

    // Set to nothing, the kept PATH counts as not set.
    const empty = { PATH: received, OPUM_ORIGINAL_PATH: "" };
    expect(childPath("push", empty)).toBe(forHooks);
    expect(planStart("lore", [], empty, at(made)).env.OPUM_ORIGINAL_PATH).toBe(
      received,
    );

    // Another program with a command of the same name doesn't get them.
    program(made.outside, "npm");
    for (const name of ["gh", "npm"])
      expect(
        planStart(name, ["push"], { PATH: received }, at(made)).env.PATH,
      ).toBe(made.outside);

    // Our own programs get it, others don't.
    const own = planStart("lore", [], { PATH: received }, at(made)).env;
    expect(own.PATH).toBe(made.outside);
    expect(own.OPUM_ORIGINAL_PATH).toBe(received);
    expect(planStart("lore", [], kept, at(made)).env.OPUM_ORIGINAL_PATH).toBe(
      received,
    );
    const other = planStart("gh", [], kept, at(made)).env;
    expect(other.OPUM_ORIGINAL_PATH).toBeUndefined();
  },
);

posixTest(
  "13: a real hook of commit-like and push calls finds the user's folders",
  () => {
    const made = tree();
    const git = Bun.which("git") as string;
    const gitFolder = dirname(git);
    const tool = join(made.project, "node_modules", ".bin");
    mkdirSync(tool, { recursive: true });
    const base: StartEnvironment = {
      HOME: made.home,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: [tool, gitFolder, "/bin", "/usr/bin"].join(delimiter),
    };
    const run = (folder: string, ...args: string[]) => {
      const plan = planStart("git", ["-C", folder, ...args], base, at(made));
      const result = spawnSync(plan.argv[0] as string, plan.argv.slice(1), {
        env: plan.env,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const remote = made.dir("remote.git");
    run(remote, "init", "--bare", "-q");
    const work = made.dir("users", "me", "work", "clone");
    run(work, "init", "-q");
    const seen = join(made.base, "seen");
    for (const hook of ["pre-push", "reference-transaction"]) {
      const file = join(work, ".git", "hooks", hook);
      writeFileSync(
        file,
        `#!/bin/sh\nprintf '%s\\n' "$PATH" >> "${seen}-${hook}"\n`,
      );
      chmodSync(file, 0o755);
    }
    const tree_ = run(work, "write-tree");
    const commit = run(
      work,
      "-c",
      "user.name=Made Up",
      "-c",
      "user.email=made-up@example.invalid",
      "commit-tree",
      tree_,
      "-m",
      "one",
    );
    run(work, "update-ref", "refs/heads/dev", commit);
    run(work, "push", "-q", remote, "refs/heads/dev:refs/heads/dev");
    for (const hook of ["pre-push", "reference-transaction"])
      expect(readFileSync(`${seen}-${hook}`, "utf8")).toContain(tool);
  },
);

posixTest("14: the lookup reads PATH, never the kept PATH", () => {
  const made = tree();
  program(made.outside, "git");
  withEnv({ PATH: "", OPUM_ORIGINAL_PATH: made.outside }, () => {
    expect(findProgram("git", process.env, process.platform, at(made))).toBe(
      null,
    );
    expect(() => planStart("git", ["push"], process.env, at(made))).toThrow(
      "Executable not found",
    );
  });
});

posixTest("16: only in the project: message names the folder", () => {
  const made = tree();
  const bin = join(made.project, "bin");
  for (const name of ["git", "gh", "lore", "opum-context"]) program(bin, name);
  const env = pathOf(bin);
  expect(refused("git", env, at(made))).toBe(refusal("git", bin));
  expect(refused("gh", env, at(made))).toBe(refusal("gh", bin));
  for (const name of ["lore", "opum-context"])
    expect(refused(name, env, at(made))).toBe(contextRefusal(name, bin));
  // Missing everywhere stays as it was.
  expect(() => planStart("claude", [], env, at(made))).toThrow(
    'Executable not found in $PATH: "claude"',
  );
});

test("17: .cmd leading into the project", () => {
  const made = tree();
  const entry = join(made.project, "cli.js");
  writeFileSync(entry, "");
  mkdirSync(join(made.outside, "node_modules", "npm", "bin"), {
    recursive: true,
  });
  const shim = (name: string, target: string): void =>
    writeFileSync(
      join(made.outside, `${name}.CMD`),
      `@node  "%~dp0\\${target}" %*\r\n`,
    );
  shim("tool", relative(made.outside, entry).split("/").join("\\"));
  writeFileSync(join(made.outside, "local.js"), "");
  shim("local", "local.js");
  writeFileSync(join(made.outside, "npm.CMD"), "@echo off\r\n");
  writeFileSync(join(made.outside, "node.exe"), "");
  symlinkSync(
    entry,
    join(made.outside, "node_modules", "npm", "bin", "npm-cli.js"),
  );
  const env = { ...pathOf(made.outside), PATHEXT: ".CMD" };
  expect(findProgram("tool", env, "win32", at(made))).toBeNull();
  expect(findProgram("npm", env, "win32", at(made))).toBeNull();
  expect(findProgram("local", env, "win32", at(made))).toBe(
    join(made.outside, "local.CMD"),
  );
});

windowsTest("18: real .cmd start", () => {
  const made = tree();
  writeFileSync(
    join(made.outside, "echo.js"),
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
  );
  writeFileSync(
    join(made.outside, "tool.cmd"),
    '@node  "%~dp0\\echo.js" %*\r\n',
  );
  const env = {
    ...process.env,
    Path: undefined,
    PATH: [made.outside, process.env.PATH].join(delimiter),
  };
  const plan = planStart("tool", ["a b", "%PATH%"], env, at(made));
  const result = spawnSync(plan.argv[0] as string, plan.argv.slice(1), {
    env: plan.env,
    encoding: "utf8",
  });
  expect(JSON.parse(result.stdout)).toEqual(["a b", "%PATH%"]);
});

windowsTest("19: short name (PROGRA~1 style)", () => {
  const made = tree();
  const project = made.dir("users", "me", "work", "a project with a long name");
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, "git.cmd"), "@echo off\r\n");
  const short = spawnSync(
    "cmd.exe",
    ["/d", "/c", `for %I in ("${project}") do @echo %~sI`],
    { encoding: "utf8", windowsVerbatimArguments: true },
  ).stdout.trim();
  // A volume without short names cannot show this case.
  expect(short).toContain("~");
  expect(find("git", pathOf(short), at(made, project))).toBeNull();
});

posixTest("20: own binary in a project install starts", () => {
  const made = tree();
  const self = ownBinary(join(made.project, "node_modules"));
  // The wrapper starts it by its full path, which is no lookup.
  const plan = planStart(self, ["a b"], pathOf(made.outside), at(made));
  expect(plan.argv).toEqual([self, "a b"]);
});

posixTest("20: our partner comes from the same project install", () => {
  const made = tree();
  const modules = join(made.project, "node_modules");
  const script = contextPackage(modules);
  const self = ownBinary(modules);
  const node = program(made.outside, "node");
  const env = pathOf(join(modules, ".bin"), made.outside);
  const place = { ...at(made), self };
  for (const name of ["lore", "opum-context"])
    expect(planStart(name, ["a b"], env, place).argv).toEqual([
      node,
      script,
      "a b",
    ]);

  // A global program never does this, and only our package counts.
  const elsewhere = ownBinary(made.dir("opt", "lib", "node_modules"));
  expect(() =>
    planStart("opum-context", [], env, { ...place, self: elsewhere }),
  ).toThrow("Executable not found");
  contextPackage(modules, "someone-else");
  expect(() => planStart("opum-context", [], env, place)).toThrow(
    "Executable not found",
  );
});

posixTest("21: project install layouts of npm and pnpm", () => {
  const made = tree();
  const node = program(made.outside, "node");
  const env = pathOf(made.outside);
  const modules = join(made.project, "node_modules");
  const store = join(modules, ".pnpm");
  const self = ownBinary(
    join(store, "@opum-ai+tasks-made-up@1.0.0", "node_modules"),
  );
  const script = contextPackage(
    join(store, "@opum-ai+context@1.0.0", "node_modules"),
  );
  link(dirname(dirname(script)), join(modules, "@opum-ai", "context"));
  expect(
    planStart("opum-context", [], env, { ...at(made), self }).argv,
  ).toEqual([node, script]);

  // npm's flat layout, started in a folder below the project's root.
  const other = tree();
  const flat = contextPackage(join(other.project, "node_modules"));
  const below = join(other.project, "docs");
  mkdirSync(below);
  const own = ownBinary(
    join(other.project, "node_modules", "@opum-ai", "tasks", "node_modules"),
  );
  expect(
    planStart("opum-context", [], env, { ...at(other, below), self: own }).argv,
  ).toEqual([node, flat]);
});

posixTest("22: call with another cwd keeps the start folder", () => {
  const made = tree();
  const file = program(made.outside, "git");
  const bin = join(made.project, "bin");
  program(bin, "git");
  const plan = planStart("git", [], pathOf(bin, made.outside), {
    ...at(made),
    cwd: made.outside,
  });
  expect(plan.argv[0]).toBe(file);
  expect(plan.env.PATH).toBe(made.outside);
});

/** The source scan for direct starts is in start-program.test.ts; this one is for lookups. */
test("23: no start and no lookup outside the shared code", () => {
  const source = join(import.meta.dir, "..", "src");
  const files = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => name.split("\\").join("/"));
  expect(files.length).toBeGreaterThan(50);
  const using = (pattern: RegExp) =>
    files
      .filter((name) => pattern.test(readFileSync(join(source, name), "utf8")))
      .sort();
  expect(using(/from "node:child_process"/)).toEqual([
    "application/migration/data-directory-migrate.ts",
    "cli/lifeline.ts",
  ]);
  expect(using(/\bBun\.which\b|\bpathDirectories\(/)).toEqual([
    "ports/process/start-program.ts",
  ]);
});

/** Each way ends in `tool`; it returns the PATH folder and, if not the project, the start folder. */
const WAYS: Array<
  [string, (made: Tree) => { folder: string; startFolder?: string }]
> = [
  [
    "a link to a .bin entry, started in home",
    (made) => {
      program(join(made.home, "node_modules", "x", "bin"), "cli.js");
      const entry = link(
        "../x/bin/cli.js",
        join(made.home, "node_modules", ".bin", "tool"),
      );
      link(entry, join(made.outside, "tool"));
      return { folder: made.outside, startFolder: made.home };
    },
  ],
  [
    "a link to a .bin entry above the project",
    (made) => {
      const modules = join(dirname(made.project), "node_modules");
      program(join(modules, "x", "bin"), "cli.js");
      link(
        link("../x/bin/cli.js", join(modules, ".bin", "tool")),
        join(made.outside, "tool"),
      );
      return { folder: made.outside };
    },
  ],
  [
    "links through the project that end outside",
    (made) => {
      const end = program(made.dir("opt", "x"), "tool");
      link(
        link(end, join(made.project, "bin", "tool")),
        join(made.outside, "tool"),
      );
      return { folder: made.outside };
    },
  ],
  [
    "links through the start folder without .git",
    (made) => {
      const startFolder = made.dir("users", "me", "notes");
      const end = program(made.dir("opt", "x"), "tool");
      link(link(end, join(startFolder, "tool")), join(made.outside, "tool"));
      return { folder: made.outside, startFolder };
    },
  ],
  [
    "a PATH folder through the project that ends outside",
    (made) => {
      program(made.dir("opt", "x"), "tool");
      const inner = link(made.dir("opt", "x"), join(made.project, "tools"));
      return { folder: link(inner, join(made.outside, "bin")) };
    },
  ],
  [
    "a linked folder within the PATH folder",
    (made) => {
      program(made.dir("opt", "x", "bin"), "tool");
      const inner = link(made.dir("opt", "x"), join(made.project, "x"));
      return { folder: join(link(inner, join(made.outside, "x")), "bin") };
    },
  ],
  [
    "a linked folder within a link's target",
    (made) => {
      program(made.dir("opt", "x", "bin"), "tool");
      const inner = link(made.dir("opt", "x"), join(made.project, "x"));
      link(join(inner, "bin", "tool"), join(made.outside, "tool"));
      return { folder: made.outside };
    },
  ],
  [
    "a program directly in home, started there",
    (made) => {
      program(made.home, "tool");
      return { folder: made.home, startFolder: made.home };
    },
  ],
  [
    "a link that lies directly in home, started there",
    (made) => {
      const end = program(made.dir("opt", "x"), "tool");
      link(link(end, join(made.home, "tool")), join(made.outside, "tool"));
      return { folder: made.outside, startFolder: made.home };
    },
  ],
];

describe("24: every step counts", () => {
  for (const [label, build] of WAYS)
    posixTest(label, () => {
      const made = tree();
      const { folder, startFolder = made.project } = build(made);
      const place = at(made, startFolder);
      expect(find("tool", pathOf(folder), place)).toBeNull();
      expect(refused("tool", pathOf(folder), place)).toBe(
        refusal("tool", folder),
      );

      // A hit that does not count doesn't end the search.
      const later = program(made.dir("later"), "tool");
      const more = pathOf(folder, made.dir("later"));
      expect(find("tool", more, place)).toBe(later);
    });
});

/** Lines of a command file outside that lead to a file of the project. */
const COMMAND_FILES: Array<
  [string, (toProject: string, project: string) => string]
> = [
  [
    "another command file, by %~dp0",
    (to) => `@"%~dp0${to}\\node_modules\\.bin\\x.cmd" %*`,
  ],
  [
    "another command file, by %dp0%",
    (to) => `@CALL "%dp0%\\${to}\\node_modules\\.bin\\x.cmd" %*`,
  ],
  [
    "a name without its extension",
    (to) => `@call "%~dp0${to}\\node_modules\\.bin\\x" %*`,
  ],
  [
    "a line without %*",
    (to) => `@"%~dp0${to}\\node_modules\\.bin\\x.cmd" %1 %2`,
  ],
  [
    "a variable that is set first",
    (to) => `SET "CLI=%~dp0${to}\\cli.js"\r\nnode "%CLI%" %*`,
  ],
  ["an absolute Node entry", (_to, project) => `@node "${project}/cli.js" %*`],
  [
    "an absolute Node entry without quotes",
    (_to, project) => `@node ${project}/cli.js %*`,
  ],
  ["a name relative to the current folder", () => "@node cli.js %*"],
  [
    "a path relative to the current folder",
    () => "@node_modules\\.bin\\x.cmd %*",
  ],
  ["a path below %CD%", () => '@"%CD%\\node_modules\\.bin\\x.cmd" %*'],
  ["a second command file outside", () => '@"%~dp0next\\step.cmd" %*'],
];

describe("25: every step of a command file counts", () => {
  for (const [label, line] of COMMAND_FILES)
    test(label, () => {
      const made = tree();
      mkdirSync(join(made.project, "node_modules", ".bin"), {
        recursive: true,
      });
      writeFileSync(
        join(made.project, "node_modules", ".bin", "x.cmd"),
        "@echo off\r\n",
      );
      writeFileSync(join(made.project, "cli.js"), "");
      const toProject = relative(made.outside, made.project)
        .split(/[\\/]/)
        .join("\\");
      writeFileSync(
        join(made.dir("tools", "next"), "step.cmd"),
        `@node "%~dp0..\\${toProject}\\cli.js" %*\r\n`,
      );
      writeFileSync(
        join(made.outside, "tool.CMD"),
        `${line(toProject, made.project)}\r\n`,
      );
      const env = { ...pathOf(made.outside), PATHEXT: ".CMD" };
      expect(findProgram("tool", env, "win32", at(made))).toBeNull();
      expect(refused("tool", env, at(made), "win32")).toBe(
        refusal("tool", made.outside),
      );

      const later = made.dir("later");
      writeFileSync(join(later, "cli.js"), "");
      writeFileSync(join(later, "tool.CMD"), '@node  "%~dp0\\cli.js" %*\r\n');
      const more = { ...env, PATH: `${made.outside};${later}` };
      expect(findProgram("tool", more, "win32", at(made))).toBe(
        join(later, "tool.CMD"),
      );

      // Started elsewhere, the same command file is found.
      const elsewhere = at(made, made.dir("users", "me", "notes"));
      expect(findProgram("tool", env, "win32", elsewhere)).toBe(
        join(made.outside, "tool.CMD"),
      );
    });
});

test("26: command files behind one another are followed 40 steps, and one may name itself", () => {
  const made = tree();
  const env = { ...pathOf(made.outside), PATHEXT: ".CMD" };
  const chain = (name: string, files: number): void => {
    for (let index = 0; index < files; index++) {
      const own = index === 0 ? name : `${name}-${index}`;
      const next =
        index === files - 1 ? "%~dp0cli.js" : `%~dp0${name}-${index + 1}.CMD`;
      writeFileSync(join(made.outside, `${own}.CMD`), `@"${next}" %*\r\n`);
    }
  };
  writeFileSync(join(made.outside, "cli.js"), "");
  chain("short", 39);
  chain("long", 40);
  writeFileSync(join(made.outside, "self.CMD"), '@"%~dp0self.CMD" %*\r\n');
  const hit = (name: string) => findProgram(name, env, "win32", at(made));
  expect(hit("short")).not.toBeNull();
  expect(hit("long")).toBeNull();
  expect(hit("self")).not.toBeNull();
});

test("27: the start folder no longer exists", () => {
  const made = tree();
  const gone = at(made, join(made.base, "gone"));
  program(made.outside, "git");
  expect(startFolderGone(gone)).toBe(true);
  expect(startFolderGone(at(made))).toBe(false);
  expect(find("git", pathOf(made.outside), gone)).toBeNull();
  expect(refused("git", pathOf(made.outside), gone)).toBe(FOLDER_GONE);
  expect(refused(process.execPath, pathOf(made.outside), gone)).toBe(
    FOLDER_GONE,
  );
});

/** What a layout provides: PATH, and where git, npm and our partner are found. */
interface Layout {
  readonly path: string[];
  readonly git: string;
  readonly npm: string;
  /** The argv that starts our partner, without arguments. */
  readonly partner: string[];
  readonly startFolder?: string;
  readonly self?: string;
}

/** The usual folders: git, npm and node outside the project. */
function usual(made: Tree) {
  const bin = made.dir("usr", "bin");
  const git = program(bin, "git");
  const node = program(bin, "node");
  const cli = program(
    made.dir("usr", "lib", "node_modules", "npm", "bin"),
    "npm-cli.js",
  );
  return { path: [bin], git, node, npm: link(cli, join(bin, "npm")) };
}

/** Our partner as a global package below `prefix`, with its link in `bin`. */
function globalPartner(prefix: string): string {
  const script = contextPackage(join(prefix, "lib", "node_modules"));
  return link(
    relative(join(prefix, "bin"), script),
    join(prefix, "bin", "opum-context"),
  );
}

/** Tasks and Context installed in the project, with the `.bin` entries of its folders on PATH. */
function inProject(made: Tree, node: string) {
  const modules = join(made.project, "node_modules");
  const script = contextPackage(modules);
  const self = ownBinary(modules);
  for (const name of ["npm", "git", "opum-context"])
    program(join(modules, ".bin"), name);
  const bins = [made.project, dirname(made.project), made.home].map((folder) =>
    join(folder, "node_modules", ".bin"),
  );
  return { partner: [node, script], self, bins };
}

const LAYOUTS: Array<[string, (made: Tree) => Layout]> = [
  [
    "npm global",
    (made) => ({
      ...usual(made),
      partner: [globalPartner(made.dir("usr"))],
    }),
  ],
  [
    "npx, installed in the project",
    (made) => {
      const more = usual(made);
      const { bins, ...own } = inProject(made, more.node);
      const gyp = made.dir("usr", "lib", "node-gyp-bin");
      return { ...more, ...own, path: [...bins, gyp, ...more.path] };
    },
  ],
  [
    "npx, not installed",
    (made) => {
      const modules = made.dir(
        "users",
        "me",
        ".npm",
        "_npx",
        "0a",
        "node_modules",
      );
      contextPackage(modules);
      const entry = link(
        "../@opum-ai/context/bin/start.cjs",
        join(modules, ".bin", "opum-context"),
      );
      const more = usual(made);
      const path = [join(modules, ".bin"), ...more.path];
      return { ...more, path, partner: [entry], self: ownBinary(modules) };
    },
  ],
  [
    "npm run, in a folder below the project's root",
    (made) => {
      const more = usual(made);
      const { bins, ...own } = inProject(made, more.node);
      const startFolder = join(made.project, "packages", "one");
      mkdirSync(startFolder, { recursive: true });
      return { ...more, ...own, startFolder, path: [...bins, ...more.path] };
    },
  ],
  [
    "pnpm",
    (made) => {
      const modules = join(made.project, "node_modules");
      const store = (id: string) =>
        join(modules, ".pnpm", `@opum-ai+${id}@1.0.0`, "node_modules");
      const script = contextPackage(store("context"));
      link(dirname(dirname(script)), join(modules, "@opum-ai", "context"));
      program(join(modules, ".bin"), "opum-context");
      const more = usual(made);
      return {
        ...more,
        path: [join(modules, ".bin"), ...more.path],
        partner: [more.node, script],
        self: ownBinary(store("tasks-made-up")),
      };
    },
  ],
  [
    "Yarn 1, with its folder of node and yarn",
    (made) => {
      const more = usual(made);
      const wrappers = made.dir("tmp", "yarn--1-0.5");
      const node = program(wrappers, "node");
      program(wrappers, "yarn");
      const { bins, ...own } = inProject(made, node);
      return { ...more, ...own, path: [wrappers, ...bins, ...more.path] };
    },
  ],
  [
    "Yarn Berry, with its folder of wrappers",
    (made) => {
      const wrappers = made.dir("tmp", "xfs-0a1b");
      const more = usual(made);
      const entry = program(wrappers, "opum-context");
      return { ...more, path: [wrappers, ...more.path], partner: [entry] };
    },
  ],
  [
    "nvm, started in home",
    (made) => {
      const prefix = made.dir("users", "me", ".nvm", "versions", "node", "v22");
      const cli = program(
        join(prefix, "lib", "node_modules", "npm", "bin"),
        "npm-cli.js",
      );
      const npm = link(
        relative(join(prefix, "bin"), cli),
        join(prefix, "bin", "npm"),
      );
      const more = usual(made);
      const partner = [globalPartner(prefix)];
      const path = [join(prefix, "bin"), ...more.path];
      return { ...more, path, npm, partner, startFolder: made.home };
    },
  ],
  [
    "Volta, started in home",
    (made) => {
      const bin = made.dir("users", "me", ".volta", "bin");
      program(bin, "volta-shim");
      const npm = link("volta-shim", join(bin, "npm"));
      const partner = [link("volta-shim", join(bin, "opum-context"))];
      const more = usual(made);
      const path = [bin, ...more.path];
      return { ...more, path, npm, partner, startFolder: made.home };
    },
  ],
  [
    "bun in home, started there",
    (made) => {
      const install = made.dir("users", "me", ".bun");
      const script = contextPackage(
        join(install, "install", "global", "node_modules"),
      );
      const entry = link(
        relative(join(install, "bin"), script),
        join(install, "bin", "opum-context"),
      );
      const more = usual(made);
      const path = [join(install, "bin"), ...more.path];
      return { ...more, path, partner: [entry], startFolder: made.home };
    },
  ],
  [
    "Homebrew",
    (made) => {
      const brew = made.dir("opt", "homebrew");
      program(join(brew, "Cellar", "git", "2.50.0", "bin"), "git");
      program(join(brew, "lib", "node_modules", "npm", "bin"), "npm-cli.js");
      const git = link(
        "../Cellar/git/2.50.0/bin/git",
        join(brew, "bin", "git"),
      );
      const npm = link(
        "../lib/node_modules/npm/bin/npm-cli.js",
        join(brew, "bin", "npm"),
      );
      const partner = [globalPartner(brew)];
      return { path: [join(brew, "bin")], git, npm, partner };
    },
  ],
  [
    "started in /, as in a container",
    (made) => ({
      ...usual(made),
      partner: [globalPartner(made.dir("usr"))],
      startFolder: "/",
    }),
  ],
];

describe("28: normal installation", () => {
  for (const [label, build] of LAYOUTS)
    posixTest(label, () => {
      const made = tree();
      const { path, git, npm, partner, startFolder, self } = build(made);
      const env = pathOf(...path);
      const place = { ...at(made, startFolder ?? made.project), self };
      const argv = (name: string) => planStart(name, [], env, place).argv;
      expect({
        git: argv("git"),
        npm: argv("npm"),
        partner: argv("opum-context"),
      }).toEqual({ git: [git], npm: [npm], partner });
    });
});

/** A source run of this program in a folder that is removed once the shell is in it. */
posixTest("29: the real program in a removed folder", () => {
  const made = tree();
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const run = (args: string[]) => {
    const gone = join(made.project, "gone");
    mkdirSync(gone);
    const script = 'cd "$1" && rmdir "$1" && shift && exec "$@"';
    const { status, stdout, stderr } = spawnSync(
      "/bin/sh",
      ["-c", script, "sh", gone, process.execPath, main, ...args],
      { encoding: "utf8" },
    );
    return { status, stdout, stderr };
  };
  const stopped = run(["task", "list", "--plain"]);
  expect(stopped.status).toBe(6);
  expect(stopped.stdout).toBe("");
  expect(stopped.stderr).toContain(FOLDER_GONE);
  expect(run(["--version"]).status).toBe(0);
});

test("30: on Windows the PATH for hooks ignores letter case and has one key", () => {
  const made = tree();
  program(made.outside, "git.EXE");
  const bin = made.dir("users", "me", "work", "project", "bin");
  const received = [bin, "", made.outside, "rel", made.outside.toUpperCase()];
  const env = {
    PATH: [...received, bin.toUpperCase(), ""].join(";"),
    Path: "other",
    PATHEXT: ".EXE",
  };
  const plan = planStart("git", ["push"], env, {
    ...at(made),
    platform: "win32",
  });
  const keys = Object.keys(plan.env).filter((key) => /^path$/i.test(key));
  expect(keys).toEqual(["PATH"]);
  expect(plan.env.PATH).toBe([made.outside, bin, "", "rel"].join(";"));

  // With a kept PATH too, and an entry in quotes.
  const second = made.dir("second");
  const lib = made.dir("users", "me", "work", "project", "lib");
  const quoted = `"${second}"`;
  const both = {
    PATH: [bin, "rel", made.outside].join(";"),
    OPUM_ORIGINAL_PATH: [quoted, lib, made.outside, "", second].join(";"),
    PATHEXT: ".EXE",
  };
  const joined = planStart("git", ["push"], both, {
    ...at(made),
    platform: "win32",
  });
  expect(joined.env.PATH).toBe(
    [made.outside, quoted, bin, lib, "rel", ""].join(";"),
  );
});

posixTest("31: node.exe beside a command file counts like any program", () => {
  const made = tree();
  const later = made.dir("later");
  writeFileSync(join(made.outside, "tool.CMD"), '@node "%~dp0\\cli.js" %*\r\n');
  writeFileSync(join(made.outside, "cli.js"), "");
  link(program(made.project, "node.exe"), join(made.outside, "node.exe"));
  const node = program(later, "node.exe");
  const env = { PATH: `${made.outside};${later}`, PATHEXT: ".EXE;.CMD" };
  const plan = planStart("tool", [], env, { ...at(made), platform: "win32" });
  expect(plan.argv).toEqual([node, join(made.outside, "cli.js")]);
});

posixTest("32: a partner command that leads out of its package", () => {
  const made = tree();
  const modules = join(made.project, "node_modules");
  const script = contextPackage(modules);
  rmSync(script);
  link(program(made.dir("elsewhere"), "start.cjs"), script);
  program(made.outside, "node");
  const global = program(made.outside, "opum-context");
  const place = { ...at(made), self: ownBinary(modules) };
  const plan = planStart("opum-context", [], pathOf(made.outside), place);
  expect(plan.argv).toEqual([global]);
});

/** A stub that records that it ran. */
function stub(folder: string, name: string, marker: string, after = "exit 1") {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\necho ran >> '${marker}'\n${after}\n`);
  chmodSync(path, 0o755);
}

/** The project as a git clone with one commit, and a PATH that starts in its `.bin`. */
function hookClone() {
  const made = tree();
  const bin = join(made.project, "node_modules", ".bin");
  const git = dirname(Bun.which("git") as string);
  const env: StartEnvironment = {
    HOME: made.home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    PATH: [bin, made.outside, git, "/bin", "/usr/bin"].join(delimiter),
  };
  const plan = (args: string[], more: StartEnvironment = {}) =>
    planStart(
      "git",
      ["-C", made.project, ...args],
      { ...env, ...more },
      at(made),
    );
  const run = (args: string[], more?: StartEnvironment) => {
    const planned = plan(args, more);
    return spawnSync(planned.argv[0] as string, planned.argv.slice(1), {
      env: planned.env,
      encoding: "utf8",
    });
  };
  const ok = (...args: string[]) => {
    const result = run(args);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  ok("init", "-q");
  const commit = ok(
    "-c",
    "user.name=Made Up",
    "-c",
    "user.email=made-up@example.invalid",
    "commit-tree",
    ok("write-tree"),
    "-m",
    "one",
  );
  ok("update-ref", "refs/heads/dev", commit);
  return { made, bin, plan, run, ok };
}

posixTest("33: fetch and push start the ssh outside the project", () => {
  const { made, bin, run } = hookClone();
  const outside = join(made.base, "ssh-outside");
  const inside = join(made.base, "ssh-project");
  stub(made.outside, "ssh", outside);
  stub(bin, "ssh", inside);
  const remote = "ssh://made-up@host.invalid/repo.git";
  // The kept PATH as not set, set to the project's `.bin` only, and set to nothing.
  for (const kept of [undefined, bin, ""])
    for (const args of [
      ["fetch", remote, "dev"],
      ["push", remote, "refs/heads/dev:refs/heads/dev"],
    ]) {
      rmSync(outside, { force: true });
      const more = kept === undefined ? {} : { OPUM_ORIGINAL_PATH: kept };
      expect(run(args, more).status).not.toBe(0);
      expect(existsSync(outside)).toBe(true);
    }
  expect(existsSync(inside)).toBe(false);
});

posixTest("34: a credential helper outside the project answers", async () => {
  const { made, bin, plan, ok } = hookClone();
  const outside = join(made.base, "helper-outside");
  const inside = join(made.base, "helper-project");
  const answer = "printf 'username=made-up\\npassword=made-up\\n'";
  stub(made.outside, "git-credential-made-up", outside, answer);
  stub(bin, "git-credential-made-up", inside, answer);
  // A local stand-in asks for a login for the made-up address.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response("", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="made-up"' },
      }),
  });
  try {
    ok("config", "http.proxy", `http://127.0.0.1:${server.port}`);
    ok("config", "credential.helper", "made-up");
    const { argv, env } = plan([
      "fetch",
      "http://host.invalid/repo.git",
      "dev",
    ]);
    const child = Bun.spawn(argv, { env, stdout: "ignore", stderr: "ignore" });
    expect(await child.exited).not.toBe(0);
  } finally {
    server.stop(true);
  }
  expect(existsSync(outside)).toBe(true);
  expect(existsSync(inside)).toBe(false);
});

posixTest("35: a hook finds a tool that only the project has", () => {
  const { made, bin, ok } = hookClone();
  const ran = join(made.base, "tool-ran");
  stub(bin, "made-up-tool", ran, "exit 0");
  const hook = join(made.project, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nexec made-up-tool\n");
  chmodSync(hook, 0o755);
  const remote = made.dir("remote.git");
  ok("init", "--bare", "-q", remote);
  ok("push", "-q", remote, "refs/heads/dev:refs/heads/dev");
  expect(existsSync(ran)).toBe(true);
});

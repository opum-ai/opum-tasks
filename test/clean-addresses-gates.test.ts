import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";

import { CliAgentPluginPort } from "../src/adapters/agents/cli-agent-plugins.ts";
import { LocalGitPort } from "../src/adapters/git/local-git.ts";
import { LoreBacklogCli } from "../src/adapters/lore/backlog-cli.ts";
import { LoreCliProjectionReader } from "../src/adapters/lore/lore-cli.ts";
import { GhRefDiscovery } from "../src/adapters/refs/gh-ref-discovery.ts";
import { git as migrationGit } from "../src/application/migration/data-directory-migrate.ts";
import { sanitizeReason } from "../src/application/refs/across-refs.ts";
import {
  AcrossRefsResults,
  acrossRefsResultsDirectory,
} from "../src/application/refs/across-refs-results.ts";

/** Addresses are cleaned before they are shown or stored. The values that must
 *  not appear are plain invented words. */

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const SRC = new URL("../src", import.meta.url).pathname;
const ACTOR = ["--actor", "t", "--actor-kind", "human"] as const;

const saved = { ...process.env };
let root: string;
let server: ReturnType<typeof Bun.serve>;
/** The sign-in header of each request the local server got. */
const logins: string[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "addresses-"));
  await writeFile(join(root, "gitconfig"), "");
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    NO_PROXY: "127.0.0.1",
    OPUM_TASKS_AGENT_PLUGINS: "off",
  });
  for (const name of ["GIT_ASKPASS", "SSH_ASKPASS", "GIT_TRACE"])
    delete process.env[name];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const login = request.headers.get("authorization");
      if (login !== null) logins.push(login);
      return new Response("no", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="r"' },
      });
    },
  });
});

afterAll(async () => {
  server.stop(true);
  for (const key of Object.keys(process.env))
    if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  await rm(root, { recursive: true, force: true });
});

interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Asynchronous, so the local server can answer while the command runs. */
async function run(
  cwd: string,
  argv: readonly string[],
  env: Record<string, string> = {},
): Promise<Run> {
  const child = Bun.spawn([...argv], {
    cwd,
    env: { ...process.env, ...env } as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

const tasks = (
  cwd: string,
  args: readonly string[],
  env?: Record<string, string>,
): Promise<Run> => run(cwd, [process.execPath, MAIN, ...args], env);

async function ok(cwd: string, argv: readonly string[]): Promise<void> {
  const result = await run(cwd, argv);
  expect({ argv, code: result.exitCode, error: result.stderr }).toMatchObject({
    argv,
    code: 0,
  });
}

/** A workspace with one committed task on `dev`. */
async function workspace(): Promise<string> {
  const work = await mkdtemp(join(root, "work-"));
  await ok(work, ["git", "init", "-q", "-b", "dev", "."]);
  await ok(work, ["git", "config", "user.email", "t@example.invalid"]);
  await ok(work, ["git", "config", "user.name", "T"]);
  const cli = [process.execPath, MAIN];
  await ok(work, [...cli, "init", "--name", "P", "--task-id-prefix", "T"]);
  await ok(work, [...cli, "task", "create", "one", ...ACTOR]);
  await ok(work, ["git", "add", "-A"]);
  await ok(work, ["git", "commit", "-qm", "one"]);
  return work;
}

/** Writes `origin` into the fixture's own config file, as `git remote` would. */
async function setOrigin(work: string, url: string, extra = ""): Promise<void> {
  const path = join(work, ".git", "config");
  const original = (await readFile(path, "utf8")).split("\n# origin\n")[0];
  await writeFile(
    path,
    `${original}\n# origin\n[remote "origin"]\n\turl = "${url}"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n${extra}`,
  );
}

const local = (userinfo: string): string =>
  `http://${userinfo}@127.0.0.1:${server.port}/o/r.git`;

/** A folder with one fake program in it. */
async function fakeProgram(name: string, body: string): Promise<string> {
  const bin = await mkdtemp(join(root, "bin-"));
  await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
  await chmod(join(bin, name), 0o755);
  return bin;
}

const printing = (line: string, code = 1): string =>
  `echo "${line}" >&2\nexit ${code}`;

async function fakeGh(line: string): Promise<string> {
  const bin = await fakeProgram("gh", printing(line));
  return `${bin}${delimiter}${process.env.PATH}`;
}

/** Runs `work` with the given PATH. */
async function withPath<T>(path: string, work: () => Promise<T>): Promise<T> {
  const before = process.env.PATH;
  process.env.PATH = path;
  try {
    return await work();
  } finally {
    process.env.PATH = before;
  }
}

const messageOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "no error",
    (error: Error) => error.message,
  );

const GIT_SEE = "Run `git ls-remote origin` to see Git's own message.";
const GH_SEE = "Run `gh pr list` to see gh's own message.";

test("a failure at a remote is named in fixed words", async () => {
  const work = await workspace();
  const port = new LocalGitPort();
  for (const userinfo of [
    "kettle",
    "user:kettle/lamp",
    "user:kettle@lamp",
    "user:kettle%2Flamp",
    "user:kettle",
  ]) {
    await setOrigin(work, local(userinfo));
    const message = await messageOf(
      port.remoteRevision(work, "origin", "refs/heads/dev"),
    );
    expect(message).toStartWith("git ls-remote failed (exit 128");
    expect(message).toEndWith(`). ${GIT_SEE}`);
    expect(message).not.toMatch(/kettle|lamp|127\.0\.0\.1|fatal/u);
  }
  await setOrigin(work, local("user:kettle"));
  expect(
    await messageOf(port.fetchRef(work, "origin", "refs/heads/dev")),
  ).toStartWith("git fetch failed (exit 128");
}, 60_000);

test("the known kinds of failure", async () => {
  const work = await workspace();
  const real = Bun.which("git") as string;
  for (const [line, ending] of [
    ["fatal: Authentication failed for 'kettle'", ", sign-in refused"],
    ["kettle: Permission denied (publickey).", ", sign-in refused"],
    ["fatal: Could not resolve host: kettle", ", host not found"],
    ["fatal: repository 'kettle' not found", ", repository not found"],
    ["Failed to connect to kettle: Connection refused", ", no connection"],
    ["ssh: connect to host kettle: Operation timed out", ", time-out"],
    ["kettle", ""],
  ] as const) {
    const bin = await fakeProgram(
      "git",
      `case " $* " in *" ls-remote "*) ${printing(line, 7).replace("\n", "; ")} ;; esac\nexec ${real} "$@"`,
    );
    const message = await withPath(
      `${bin}${delimiter}${process.env.PATH}`,
      () =>
        messageOf(
          new LocalGitPort().remoteRevision(work, "origin", "refs/heads/dev"),
        ),
    );
    expect(message).toBe(`git ls-remote failed (exit 7${ending}). ${GIT_SEE}`);
  }
}, 60_000);

test("a failure of `gh` is named in fixed words", async () => {
  const work = await workspace();
  const list = async (body: string): Promise<string> => {
    const bin = await fakeProgram("gh", body);
    return withPath(`${bin}${delimiter}${process.env.PATH}`, () =>
      messageOf(
        new GhRefDiscovery(new LocalGitPort()).listOpenPullRequests(
          work,
          "o/r",
          "dev",
        ),
      ),
    );
  };
  const line = "HTTP 401 for https://user:kettle@h.example/api";
  expect(await list(printing(line))).toBe(
    `gh pr list failed (exit 1, sign-in refused). ${GH_SEE}`,
  );
  expect(await list(`echo "[]"\n${printing(line, 0)}`)).toBe(
    `gh pr list reported no usable rows and printed a message (exit 0, sign-in refused). ${GH_SEE}`,
  );
  expect(await list(`echo kettle\n${printing(line, 0)}`)).toBe(
    "gh pr list did not return JSON.",
  );
  expect(await list("kill -KILL $$")).toBe(
    `gh pr list failed (signal SIGKILL). ${GH_SEE}`,
  );
});

test("other messages from Git are cleaned", async () => {
  const work = await workspace();
  const bin = await fakeProgram(
    "git",
    printing("fatal: https://user:kettle@h.example/o"),
  );
  const message = await withPath(bin, () =>
    messageOf(new LocalGitPort().readRevision(work, "HEAD")),
  );
  expect(message).toBe("fatal: https://h.example/o");
});

test("a migration's Git messages are cleaned", async () => {
  const bin = await fakeProgram(
    "git",
    printing("fatal: https://user:kettle@h.example/o"),
  );
  const result = await withPath(bin, async () =>
    migrationGit(root, ["status"]),
  );
  expect(result.stderr).toBe("fatal: https://h.example/o\n");
});

test("Lore's messages are cleaned", async () => {
  const bin = await fakeProgram(
    "lore",
    printing("failed at https://user:kettle@h.example/o"),
  );
  const executable = join(bin, "lore");
  for (const make of [
    () => new LoreCliProjectionReader({ executable }).exportProjection(),
    () => new LoreBacklogCli(undefined, executable).status("m"),
  ])
    expect(await messageOf(make())).toBe("failed at https://h.example/o");
});

test("an agent runtime's messages are cleaned before they are cut", async () => {
  // The address stands across the cut: the part before it would hold the
  // password and no `@`.
  const lineAt = (cut: number): string =>
    `${"x ".repeat(cut)}`.slice(0, cut - "https://user:kettle".length) +
    "https://user:kettle@h.example/o";
  const port = async (body: string): Promise<CliAgentPluginPort> => {
    const bin = await fakeProgram("claude", body);
    return new CliAgentPluginPort(root, {
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
  };
  const listing = await (await port(printing(lineAt(200)))).list("claude");
  expect(listing).toMatchObject({ kind: "unavailable" });
  expect((listing as { reason: string }).reason).toContain("exited 1: x ");
  expect((listing as { reason: string }).reason).not.toContain("kettle");
  const outcome = await (await port(printing(lineAt(300)))).update("claude");
  expect(outcome.ok).toBe(false);
  expect(outcome.detail).toContain("exited 1: x ");
  expect(outcome.detail).not.toContain("kettle");
});

test("a reason is cleaned", () => {
  expect(sanitizeReason("at https://user:kettle@h.example/o")).toBe(
    "at https://h.example/o",
  );
});

test("errors are cleaned", async () => {
  const work = await workspace();
  const address = "https://user:kettle@h.example/o";
  for (const args of [
    ["task", "list", "--across-refs", "--pr", address],
    ["task", "list", `--${address}`],
    ["help", address],
  ]) {
    const result = await tasks(work, [...args, "--json"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("h.example");
    expect(result.stderr).not.toContain("kettle");
  }
}, 60_000);

test("a ref that is an address is refused", async () => {
  const work = await workspace();
  for (const args of [
    ["task", "list", "--across-refs", "--ref"],
    ["task", "view", "T-1", "--ref"],
  ]) {
    const result = await tasks(work, [
      ...args,
      "https://kettle@h.example/o",
      "--json",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout + result.stderr).not.toContain("kettle");
  }
}, 60_000);

test("a ref with `@` is refused only where it reads as an address", async () => {
  const work = await workspace();
  const refused = "--ref takes the name of a ref, not an address.";
  for (const [ref, expected] of [
    ["u:kettle@h.example:o/r", true],
    ["u:kettle@h", true],
    ["kettle@h.example:o/r", true],
    ["kettle@h:o", true],
    ["user@{upstream}", false],
    ["HEAD@{1}", false],
    ["feature/a@b", false],
    ["pkg@1.0.1", false],
    ["kettle@h.example/o", false],
    ["kettle@127.0.0.1/o", false],
    ["jeremy@corp.com/fix", false],
    ["feature/a@b.co", false],
    ["pkg@2.0.0-rc.next", false],
  ] as const) {
    for (const args of [
      ["task", "list", "--across-refs", "--ref"],
      ["task", "view", "T-1", "--ref"],
    ]) {
      const result = await tasks(work, [...args, ref, "--json"]);
      expect({
        ref,
        args,
        refused: result.stderr.includes(refused),
      }).toEqual({ ref, args, refused: expected });
    }
  }
}, 120_000);

test("a branch whose name has `@` can be read", async () => {
  const work = await workspace();
  for (const ref of [
    "jeremy@corp.com/fix",
    "feature/a@b.co",
    "pkg@2.0.0-rc.next",
  ]) {
    await ok(work, ["git", "branch", ref]);
    for (const args of [
      ["task", "list", "--across-refs", "--ref"],
      ["task", "view", "T-1", "--ref"],
    ]) {
      const result = await tasks(work, [...args, ref, "--json"]);
      expect({ ref, args, code: result.exitCode }).toEqual({
        ref,
        args,
        code: 0,
      });
      expect(result.stdout).toContain("T-1");
    }
  }
}, 120_000);

test("a fetch that Git starts by itself is named in fixed words", async () => {
  const work = await workspace();
  await ok(work, ["git", "config", "uploadpack.allowFilter", "true"]);
  const clone = join(await mkdtemp(join(root, "partial-")), "clone");
  const options = ["-q", "--filter=tree:0", "--no-checkout"];
  await ok(work, ["git", "clone", ...options, `file://${work}`, clone]);
  const origin = "ssh://kettle@h.invalid/o/r.git";
  await ok(clone, ["git", "config", "remote.origin.url", origin]);
  const ssh = await fakeProgram(
    "ssh",
    printing("kettle@h.example: Permission denied (publickey).", 255),
  );
  process.env.GIT_SSH_COMMAND = join(ssh, "ssh");
  try {
    const port = new LocalGitPort();
    const message = await messageOf(
      port.listBlobsRequired(clone, "HEAD", ".quest/tasks"),
    );
    expect(message).toBe(
      `git ls-tree failed (exit 128, sign-in refused). ${GIT_SEE}`,
    );
    // A name that does not resolve stays in Git's words.
    expect(await messageOf(port.readRevision(clone, "none"))).toStartWith(
      "fatal: ",
    );
  } finally {
    delete process.env.GIT_SSH_COMMAND;
  }
}, 60_000);

test("Git receives the configured address", async () => {
  const work = await workspace();
  await setOrigin(work, local("user:kettle"));
  logins.length = 0;
  await new LocalGitPort()
    .remoteRevision(work, "origin", "refs/heads/dev")
    .catch(() => undefined);
  expect(logins).toContain(`Basic ${btoa("user:kettle")}`);
}, 60_000);

test("a repository name outside GitHub's characters is not a name", async () => {
  const work = await workspace();
  const port = new LocalGitPort();
  await setOrigin(work, "git@github.com:o/r.git?access=kettle");
  expect(await port.remoteForge(work, "origin")).toEqual({
    kind: "unsupported",
  });
  await setOrigin(work, "https://user:kettle@github.com/o/r.git?access=kettle");
  expect(await port.remoteForge(work, "origin")).toEqual({
    kind: "github",
    slug: "o/r",
  });
  await setOrigin(work, "https://github.com/o//r.git");
  expect(await port.remoteForge(work, "origin")).toEqual({
    kind: "github",
    slug: "o/r",
  });
});

/** Files that start a program and never quote what it printed. */
const QUOTES_NOTHING: Readonly<Record<string, string>> = {
  "adapters/refs/gh-ref-discovery.ts": "its errors are fixed texts",
  "adapters/workspaces/local-workspaces.ts": "its errors are fixed texts",
  "adapters/migration/backlog/importer.ts": "its errors are fixed texts",
  "adapters/migration/jira/importer.ts": "reads the output, quotes none of it",
  "ports/process/start-program.ts": "starts nothing itself",
};

test("every program start is covered", async () => {
  const files = (await readdir(SRC, { recursive: true })).filter((file) =>
    file.endsWith(".ts"),
  );
  let starts = 0;
  const uncovered: string[] = [];
  for (const file of files) {
    const text = await readFile(join(SRC, file), "utf8");
    if (!/\bplanStart\(/u.test(text)) continue;
    starts += 1;
    const name = file.replaceAll("\\", "/");
    if (!/\bcleanAddresses\(/u.test(text) && !(name in QUOTES_NOTHING))
      uncovered.push(name);
  }
  expect(starts).toBeGreaterThanOrEqual(9);
  expect(uncovered).toEqual([]);
});

const KEY = "a".repeat(64);
const EARLIER = [`${KEY}.json`, `${KEY}.json.12.ab.tmp`];
const KEPT = [`${KEY}.v3.json`, `${KEY}.v3.json.12.ab.tmp`, "notes.json"];

test("older records are removed, by name alone", async () => {
  const removed: string[] = [];
  const note = await new AcrossRefsResults("/results", {
    io: {
      readdir: async () => [...EARLIER, ...KEPT],
      unlink: async (path) => {
        removed.push(relative("/results", path));
      },
      readFile: async () => {
        throw new Error("opened");
      },
      stat: async () => {
        throw new Error("examined");
      },
    },
  }).removeEarlier?.();
  expect(note).toBeNull();
  expect(removed).toEqual(EARLIER);
});

test("a record that cannot be removed gives one note", async () => {
  const note = await new AcrossRefsResults("/results", {
    io: {
      readdir: async () => EARLIER,
      unlink: async () => {
        throw Object.assign(new Error("kettle"), { code: "EACCES" });
      },
    },
  }).removeEarlier?.();
  expect(note).toBe(
    "note: 2 earlier across-refs result file(s) in /results could not be removed (EACCES).",
  );
});

test("a results folder that is a link is left alone", async () => {
  const target = await mkdtemp(join(root, "target-"));
  await writeFile(join(target, `${KEY}.json`), "one");
  const link = join(root, "linked-results");
  await symlink(target, link);
  expect(await new AcrossRefsResults(link).removeEarlier?.()).toBe(
    `note: ${link} is a symbolic link, so no earlier across-refs result file was removed.`,
  );
  expect(await readdir(target)).toEqual([`${KEY}.json`]);
});

async function filesBelow(directory: string): Promise<string[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test("output and files hold clean addresses", async () => {
  const work = await workspace();
  const results = acrossRefsResultsDirectory(join(work, ".git"));
  await mkdir(results, { recursive: true });
  await writeFile(join(results, `${KEY}.json`), "kettle lamp");
  const gh = await fakeGh("failed for https://user:kettle@h.example/api");
  const port = server.port;
  const github = "http://user:kettle@github.com/o/r.git";
  const proxy = `[http]\n\tproxy = http://127.0.0.1:${port}\n`;
  const rewrite = `[url "http://user:kettle@127.0.0.1:${port}/"]\n\tinsteadOf = short:\n`;
  const origins: readonly (readonly [string, string?])[] = [
    [local("kettle")],
    [local("user:kettle")],
    [local("user:kettle/lamp")],
    [local("user:kettle@lamp")],
    [local("user:kettle%2Flamp")],
    [`http://127.0.0.1:${port}/o/r.git?access=kettle`],
    ["user:kettle@h.invalid/o/r.git"],
    ["short:o/r.git", rewrite],
    [github, proxy],
    // The proxy is local, so the made-up host is never looked up.
    ["https://kettle/lamp@h.invalid/o/r.git", proxy],
    ["ssh://user:kettle@h.invalid/o/r.git"],
  ];
  const ssh = join(
    await fakeProgram(
      "ssh",
      printing("user:kettle@h.example: Permission denied (publickey).", 255),
    ),
    "ssh",
  );
  const forms = [
    ["--json"],
    ["--plain"],
    ["--allow-partial", "--json"],
    ["--allow-partial", "--plain"],
    ["--pr", "1", "--allow-partial", "--json"],
    ["--ref", "dev", "--json"],
  ];
  const secret = /kettle|lamp/u;
  let files = 0;
  /** The text of every record of this version that was read. */
  let records = "";
  for (const [url, extra] of origins) {
    await setOrigin(work, url, extra);
    const config = await readFile(join(work, ".git", "config"), "utf8");
    expect(config).toMatch(secret);
    for (const [index, form] of forms.entries()) {
      for (const trace of index === 2 ? ["0", "1"] : ["0"]) {
        const result = await tasks(
          work,
          ["task", "list", "--across-refs", ...form],
          { PATH: gh, GIT_TRACE: trace, GIT_SSH_COMMAND: ssh },
        );
        expect({
          url,
          form,
          trace,
          shown: secret.exec(result.stdout + result.stderr)?.input,
        }).toEqual({ url, form, trace, shown: undefined });
      }
    }
    for (const file of await filesBelow(join(work, ".git"))) {
      const name = relative(join(work, ".git"), file);
      if (name === "config") continue;
      // Git itself writes the address it fetched from into this file.
      if (name === "FETCH_HEAD" && url.includes("?")) continue;
      files += 1;
      const text = (await readFile(file)).toString("latin1");
      if (name.endsWith(".v3.json")) records += text;
      expect({ url, name, held: secret.test(text) }).toEqual({
        url,
        name,
        held: false,
      });
    }
  }
  expect(files).toBeGreaterThan(20);
  expect(records).toContain("git ls-remote failed (exit 128");
  expect(records).toContain("sign-in refused");
  expect(await readdir(results)).not.toContain(`${KEY}.json`);
}, 240_000);

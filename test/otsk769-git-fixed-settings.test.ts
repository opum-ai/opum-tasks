import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runQuest } from "../src/cli/main.ts";
import { LocalGitPort } from "../src/adapters/git/local-git.ts";
import { recordsInGit } from "../src/application/migration/records-in-git.ts";
import { commitOwnedOperation } from "../src/application/mutations/mutations.ts";

/**
 * OTSK-769: reads ask Git with fixed settings. A repository can configure a
 * program that Git starts -- `core.fsmonitor` for the file-system monitor,
 * `gpg.program` with `log.showSignature` for signature checks, a hook through
 * `core.hooksPath` or the `hook.<name>` settings -- and a read must never
 * start it. Each test names a harmless marker program in the settings: the
 * code under test must not start it, and a control invocation without the
 * fixed setting must.
 */

// The hook tests below use shell scripts for their markers; Windows cannot
// run them, so they are skipped there.
const onWindows = process.platform === "win32";

/** Git for Windows hands a configured program to sh, which eats backslashes;
 * give Git and the script's marker path forward slashes on Windows. */
const gitPath = (path: string) =>
  onWindows ? path.replaceAll("\\", "/") : path;

const roots: string[] = [];
const previousStore = process.env.OPUM_TASKS_TASK_STORE;
const previousConfigCount = process.env.GIT_CONFIG_COUNT;
const previousConfigKey0 = process.env.GIT_CONFIG_KEY_0;
const previousConfigValue0 = process.env.GIT_CONFIG_VALUE_0;
const previousConfig = process.env.GIT_CONFIG;
const restoreEnv = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
afterEach(async () => {
  if (previousStore === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
  else process.env.OPUM_TASKS_TASK_STORE = previousStore;
  restoreEnv("GIT_CONFIG_COUNT", previousConfigCount);
  restoreEnv("GIT_CONFIG_KEY_0", previousConfigKey0);
  restoreEnv("GIT_CONFIG_VALUE_0", previousConfigValue0);
  restoreEnv("GIT_CONFIG", previousConfig);
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "otsk769-"));
  roots.push(root);
  return root;
}

function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** A marker file a started program leaves behind. */
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** A committed worktree with `.quest/tasks/T-1.json` tracked. */
async function trackedRepo(): Promise<string> {
  const root = await temporary();
  git(root, ["init", "-q", "-b", "work"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await writeFile(join(root, ".quest/tasks/T-1.json"), '{"id":"T-1"}\n');
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

/** A hook program that leaves a marker file behind when Git runs it. */
async function markerHook(
  root: string,
  script: string,
  marker: string,
): Promise<string> {
  const hook = join(root, script);
  await writeFile(hook, `#!/bin/sh\n: > "${marker}"\n`);
  await chmod(hook, 0o755);
  return hook;
}

/** A date later than any index: Git takes a file that is not older than the
 * index for possibly changed, so every read that may write the index does. A
 * date in the past would be used up by the first of these reads. */
const AHEAD = "2037-01-01T00:00:00Z";

/** The file's time, set to a date no index entry holds, so a read that
 * refreshes the index finds it stale. */
const setTime = (path: string, time: string) =>
  utimes(path, new Date(time), new Date(time));

/** Whether this Git runs a hook named in the settings (`hook.<name>.event`
 * with `hook.<name>.command`) when a plain `status` refreshes the index: the
 * control the settings-hook test depends on. Older Git does not know these
 * settings, and a test without its control proves nothing, so it skips. */
function settingsHookControlWorks(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "otsk769-hook-probe-"));
  try {
    const init = spawnSync("git", ["-C", probe, "init", "-q", "-b", "work"], {
      encoding: "utf8",
    });
    if (init.status !== 0) return false;
    // The control writes the index only when it has entries to refresh.
    writeFileSync(join(probe, "base.txt"), "base\n");
    for (const args of [
      ["-C", probe, "add", "-A"],
      [
        "-C",
        probe,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "base",
      ],
    ])
      if (spawnSync("git", args, { encoding: "utf8" }).status !== 0)
        return false;
    const marker = join(probe, "ran");
    writeFileSync(join(probe, "marker.sh"), `#!/bin/sh\n: > "${marker}"\n`, {
      mode: 0o755,
    });
    for (const [key, value] of [
      ["hook.probe.event", "post-index-change"],
      ["hook.probe.command", join(probe, "marker.sh")],
    ] as const)
      if (
        spawnSync("git", ["-C", probe, "config", key, value], {
          encoding: "utf8",
        }).status !== 0
      )
        return false;
    writeFileSync(join(probe, "touched"), "x\n");
    utimesSync(join(probe, "base.txt"), new Date(AHEAD), new Date(AHEAD));
    spawnSync("git", ["-C", probe, "status", "--porcelain"], {
      encoding: "utf8",
    });
    return existsSync(marker);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const settingsHookControl = settingsHookControlWorks();

const hasControlCharacter = (text: string): boolean =>
  [...text].some((one) => one < " " || one === "\u007F");

test("the records check asks Git with fixed settings", async () => {
  const root = await temporary();
  git(root, ["init", "-q", "-b", "work"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  await mkdir(join(root, ".opum/tasks/tasks"), { recursive: true });
  await writeFile(join(root, ".opum/tasks/tasks/T-1.json"), '{"id":"T-1"}\n');
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  // The repository names a harmless marker program as its file-system
  // monitor; Git starts it when it consults the monitor.
  const marker = join(root, "marker");
  const monitor = join(root, "monitor.sh");
  await writeFile(monitor, `#!/bin/sh\n: > "${gitPath(marker)}"\n`);
  await chmod(monitor, 0o755);
  git(root, ["config", "core.fsmonitor", gitPath(monitor)]);
  expect(await exists(marker)).toBe(false);
  const report = await recordsInGit(root, root);
  expect(report.check, JSON.stringify(report)).toEqual({ checked: true });
  expect(await exists(marker)).toBe(false);
  // The control: the same listing without the fixed setting starts it.
  git(root, ["ls-files", "-z", "--", ":(icase).quest", ":(icase).opum/tasks"]);
  expect(await exists(marker)).toBe(true);
});

test("the operation journal asks Git with fixed settings", async () => {
  const root = await temporary();
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "quest@example.test"]);
  git(root, ["config", "user.name", "Quest Test"]);
  await writeFile(join(root, "README.md"), "base\n");
  git(root, ["add", "README.md"]);
  // The base commit is signed, by a stand-in that never touches the marker.
  const signer = join(root, "signer.sh");
  await writeFile(
    signer,
    [
      "#!/bin/sh",
      "cat > /dev/null",
      "printf '[GNUPG:] SIG_CREATED D 1 8 00 1700000000 ABCDEF1234567890ABCDEF1234567890ABCDEF12\\n' >&2",
      "printf '%s\\n%s\\n%s\\n%s' '-----BEGIN PGP SIGNATURE-----' '' 'garbage' '-----END PGP SIGNATURE-----'",
      "",
    ].join("\n"),
  );
  await chmod(signer, 0o755);
  git(root, [
    "-c",
    `gpg.program=${signer}`,
    "-c",
    "commit.gpgSign=true",
    "commit",
    "-q",
    "-m",
    "base",
  ]);
  // The repository asks a harmless marker program to check signatures; Git
  // starts it when `git log` verifies a commit.
  const marker = join(root, "marker");
  const checker = join(root, "checker.sh");
  await writeFile(checker, `#!/bin/sh\n: > "${marker}"\nexit 1\n`);
  await chmod(checker, 0o755);
  git(root, ["config", "log.showSignature", "true"]);
  git(root, ["config", "gpg.program", checker]);
  const port = new LocalGitPort();
  const first = await commitOwnedOperation(port, operation(root, "op-1"));
  expect(first.kind).toBe("success");
  const retry = await commitOwnedOperation(port, operation(root, "op-1"));
  expect(retry).toMatchObject({ kind: "success", recovered: true });
  const divergent = await commitOwnedOperation(port, {
    ...operation(root, "op-1", ".quest/tasks/T-2.json"),
  });
  expect(divergent).toMatchObject({ kind: "conflict" });
  expect(await exists(marker)).toBe(false);
  // The control: the same history without the fixed setting starts it.
  git(root, ["log", "--format=%H"]);
  expect(await exists(marker)).toBe(true);
});

function operation(
  root: string,
  operationId: string,
  path = ".quest/tasks/T-1.json",
) {
  return {
    repositoryPath: root,
    targetRef: "refs/heads/main",
    operationId,
    message: "quest mutation",
    ownedPaths: [path],
    changes: [{ path, content: '{"schemaVersion":1}\n' }],
  };
}

test("migrate and its dry run never start the repository's monitor or its hooks", async () => {
  const root = await temporary();
  git(root, ["init", "-q", "-b", "work"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await writeFile(join(root, ".quest/tasks/T-1.json"), '{"id":"T-1"}\n');
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  // The repository names a harmless marker program as its file-system
  // monitor, and a marker hook through its hooks path.
  const fsMarker = join(root, "fs-marker");
  const monitor = join(root, "monitor.sh");
  await writeFile(monitor, `#!/bin/sh\n: > "${gitPath(fsMarker)}"\n`);
  await chmod(monitor, 0o755);
  git(root, ["config", "core.fsmonitor", gitPath(monitor)]);
  const hookMarker = join(root, "hook-marker");
  const hooks = join(root, "hooks");
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, "post-index-change"),
    `#!/bin/sh\n: > "${gitPath(hookMarker)}"\n`,
  );
  await chmod(join(hooks, "post-index-change"), 0o755);
  git(root, ["config", "core.hooksPath", gitPath(hooks)]);
  // The controls: a plain listing starts the monitor, and a plain add that
  // changes the index starts the hook.
  git(root, ["ls-files", "-z"]);
  expect(await exists(fsMarker)).toBe(true);
  await writeFile(join(root, "extra.txt"), "x\n");
  git(root, ["add", "extra.txt"]);
  expect(await exists(hookMarker)).toBe(true);
  await rm(fsMarker);
  await rm(hookMarker);
  // Neither migrate nor its dry run starts either marker.
  process.env.OPUM_TASKS_TASK_STORE = root;
  const dry = await runQuest(["migrate", "--dry-run", "--json"], false, false);
  expect(dry.exitCode, dry.stderr).toBe(0);
  expect(await exists(fsMarker)).toBe(false);
  expect(await exists(hookMarker)).toBe(false);
  const real = await runQuest(["migrate", "--json"], false, false);
  expect(real.exitCode, real.stderr).toBe(0);
  expect(await exists(fsMarker)).toBe(false);
  expect(await exists(hookMarker)).toBe(false);
});

test.skipIf(!settingsHookControl)(
  "migrate and its dry run never start a hook named in the settings",
  async () => {
    const root = await temporary();
    git(root, ["init", "-q", "-b", "work"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "t"]);
    await mkdir(join(root, ".quest/tasks"), { recursive: true });
    await writeFile(join(root, ".quest/tasks/T-1.json"), '{"id":"T-1"}\n');
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "base"]);
    // The repository names two harmless marker programs as hooks in its
    // settings, one under a plain name and one under a name that holds `=`;
    // Git starts each whenever the index changes.
    const plainMarker = join(root, "plain-marker");
    const plainHook = join(root, "plain-hook.sh");
    await writeFile(plainHook, `#!/bin/sh\n: > "${plainMarker}"\n`);
    await chmod(plainHook, 0o755);
    git(root, ["config", "hook.mark.event", "post-index-change"]);
    git(root, ["config", "hook.mark.command", plainHook]);
    const equalsMarker = join(root, "equals-marker");
    const equalsHook = join(root, "equals-hook.sh");
    await writeFile(equalsHook, `#!/bin/sh\n: > "${equalsMarker}"\n`);
    await chmod(equalsHook, 0o755);
    git(root, ["config", "hook.a=b.event", "post-index-change"]);
    git(root, ["config", "hook.a=b.command", equalsHook]);
    // The control: a plain status that refreshes the index starts both. (The
    // test skipped above where this Git does not know the settings hooks.)
    // An untracked file alone does not make Git rewrite the index; a tracked
    // file with a time ahead does, here and in migrate's own reads below.
    await setTime(join(root, ".quest/tasks/T-1.json"), AHEAD);
    await writeFile(join(root, "extra.txt"), "x\n");
    git(root, ["status", "--porcelain"]);
    expect(await exists(plainMarker)).toBe(true);
    expect(await exists(equalsMarker)).toBe(true);
    await rm(plainMarker);
    await rm(equalsMarker);
    // Neither migrate nor its dry run starts either hook: the reads do not
    // write the index, and the one `git add` turns each hook off for that one
    // command.
    process.env.OPUM_TASKS_TASK_STORE = root;
    const dry = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(await exists(plainMarker)).toBe(false);
    expect(await exists(equalsMarker)).toBe(false);
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(0);
    expect(await exists(plainMarker)).toBe(false);
    expect(await exists(equalsMarker)).toBe(false);
  },
);

test.skipIf(onWindows || !settingsHookControl)(
  "migrate switches off a settings hook when GIT_CONFIG names another file",
  async () => {
    const root = await trackedRepo();
    const marker = join(root, "marker");
    const hook = await markerHook(root, "hook.sh", marker);
    git(root, ["config", "hook.mark.event", "post-index-change"]);
    git(root, ["config", "hook.mark.command", hook]);
    // The control: a plain status that refreshes the index starts the hook.
    // The tracked file gets a time ahead, so Git rewrites the index here and
    // in migrate's own reads below.
    await setTime(join(root, ".quest/tasks/T-1.json"), AHEAD);
    await writeFile(join(root, "extra.txt"), "x\n");
    git(root, ["status", "--porcelain"]);
    expect(await exists(marker)).toBe(true);
    await rm(marker);
    // GIT_CONFIG names a different file: a config read that honours it does
    // not see the repository's hook, so migrate must still switch it off.
    const other = join(root, "other.gitconfig");
    await writeFile(other, "");
    process.env.GIT_CONFIG = other;
    process.env.OPUM_TASKS_TASK_STORE = root;
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(0);
    expect(JSON.parse(real.stdout).data.outcome).toBe("migrated");
    expect(await exists(marker)).toBe(false);
  },
);

test.skipIf(onWindows || !settingsHookControl)(
  "migrate and its dry run never start a settings hook through the diff read, even when the index is stale",
  async () => {
    const root = await trackedRepo();
    const marker = join(root, "marker");
    const hook = await markerHook(root, "hook.sh", marker);
    git(root, ["config", "hook.mark.event", "post-index-change"]);
    git(root, ["config", "hook.mark.command", hook]);
    const record = join(root, ".quest/tasks/T-1.json");
    // The control: a plain status with a stale index starts the hook.
    await setTime(record, "2020-01-01T00:00:00Z");
    git(root, ["status", "--porcelain"]);
    expect(await exists(marker)).toBe(true);
    await rm(marker);
    // The `diff` of each run refreshes the index too; each run gets its own
    // stale time so its `diff` has something to write.
    process.env.OPUM_TASKS_TASK_STORE = root;
    await setTime(record, "2021-01-01T00:00:00Z");
    const dry = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(await exists(marker)).toBe(false);
    await setTime(record, "2022-01-01T00:00:00Z");
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(0);
    expect(await exists(marker)).toBe(false);
    expect(JSON.parse(real.stdout).data.outcome).toBe("migrated");
  },
);

test.skipIf(onWindows)(
  "migrate refuses a hook name whose bytes are not text, in a dry run and a real run, before the first write",
  async () => {
    const root = await trackedRepo();
    const marker = join(root, "marker");
    const hook = await markerHook(root, "hook.sh", marker);
    // The name holds a byte that is not UTF-8; only a direct write into the
    // config file can put it there, and no argument can carry it out again.
    await appendFile(
      join(root, ".git/config"),
      Buffer.from(
        `[hook "a\xFFb"]\n\tevent = post-index-change\n\tcommand = ${hook}\n`,
        "latin1",
      ),
    );
    process.env.OPUM_TASKS_TASK_STORE = root;
    const dry = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(dry.exitCode, dry.stderr).toBe(5);
    expect(JSON.parse(dry.stderr).message).toContain(
      "The name of a Git hook setting has a character that can't be passed on:",
    );
    expect(JSON.parse(dry.stderr).message).toContain(
      "Nothing was written. Rename or remove it in the Git settings, then run migrate again.",
    );
    // The name is shown safely: no control character reaches the message.
    expect(hasControlCharacter(JSON.parse(dry.stderr).message)).toBe(false);
    expect(await exists(marker)).toBe(false);
    expect(await exists(join(root, ".quest"))).toBe(true);
    expect(await exists(join(root, ".opum"))).toBe(false);
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(5);
    expect(await exists(marker)).toBe(false);
    expect(await exists(join(root, ".quest"))).toBe(true);
    expect(await exists(join(root, ".opum"))).toBe(false);
  },
);

test.skipIf(onWindows)(
  "migrate refuses a hook name with a carriage return, in a dry run and a real run, before the first write",
  async () => {
    const root = await trackedRepo();
    const marker = join(root, "marker");
    const hook = await markerHook(root, "hook.sh", marker);
    await appendFile(
      join(root, ".git/config"),
      Buffer.from(
        `[hook "a\rb"]\n\tevent = post-index-change\n\tcommand = ${hook}\n`,
        "latin1",
      ),
    );
    process.env.OPUM_TASKS_TASK_STORE = root;
    const dry = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(dry.exitCode, dry.stderr).toBe(5);
    expect(JSON.parse(dry.stderr).message).toContain(
      "The name of a Git hook setting has a character that can't be passed on:",
    );
    // The name is shown as an escape, not as a raw carriage return.
    expect(JSON.parse(dry.stderr).message).toContain('"a\\rb"');
    expect(hasControlCharacter(JSON.parse(dry.stderr).message)).toBe(false);
    expect(await exists(marker)).toBe(false);
    expect(await exists(join(root, ".quest"))).toBe(true);
    expect(await exists(join(root, ".opum"))).toBe(false);
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(5);
    expect(await exists(marker)).toBe(false);
    expect(await exists(join(root, ".quest"))).toBe(true);
    expect(await exists(join(root, ".opum"))).toBe(false);
  },
);

test.skipIf(onWindows || !settingsHookControl)(
  "a hook setting that only the move brings in is switched off at the add, and the move is staged",
  async () => {
    const root = await trackedRepo();
    const marker = join(root, "marker");
    const hook = await markerHook(root, "hook.sh", marker);
    // A committed config file under .quest/ that only exists at the path the
    // include names once the move has put it there.
    await writeFile(
      join(root, ".quest/extra.cfg"),
      `[hook "late"]\n\tevent = post-index-change\n\tcommand = ${hook}\n`,
    );
    git(root, ["config", "include.path", "../.opum/tasks/extra.cfg"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "include"]);
    // Before the move the include names nothing, so no hook has run; after it
    // the file exists and the hook would run at the `add` -- the reading
    // directly before it switches it off.
    expect(await exists(marker)).toBe(false);
    process.env.OPUM_TASKS_TASK_STORE = root;
    const result = await runQuest(["migrate", "--json"], false, false);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      outcome: "migrated",
      staged: true,
    });
    expect(await exists(marker)).toBe(false);
    expect(await exists(join(root, ".opum/tasks/extra.cfg"))).toBe(true);
    // The move is staged: every status entry is an index change, with the
    // worktree column empty.
    for (const line of git(root, ["status", "--porcelain"]).split("\n"))
      expect(line === "" || line[1] === " ", line).toBe(true);
  },
);

test.skipIf(onWindows)(
  "a hook name the move brings in that cannot be passed on ends with the moved message, and no add runs",
  async () => {
    const root = await trackedRepo();
    const marker = join(root, "marker");
    const hook = await markerHook(root, "hook.sh", marker);
    // The committed config file under .quest/ holds a name with a carriage
    // return; before the move the include names nothing, after it the second
    // reading sees the name and refuses to run the `add`.
    await writeFile(
      join(root, ".quest/extra.cfg"),
      Buffer.from(
        `[hook "a\rb"]\n\tevent = post-index-change\n\tcommand = ${hook}\n`,
        "latin1",
      ),
    );
    git(root, ["config", "include.path", "../.opum/tasks/extra.cfg"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "include"]);
    process.env.OPUM_TASKS_TASK_STORE = root;
    const result = await runQuest(["migrate", "--json"], false, false);
    expect(result.exitCode, result.stderr).toBe(6);
    expect(JSON.parse(result.stderr).message).toContain(
      "but staging them failed:",
    );
    expect(JSON.parse(result.stderr).message).toContain(
      "The name of a Git hook setting has a character that can't be passed on:",
    );
    expect(await exists(marker)).toBe(false);
    // The move itself happened; only the index step did not run.
    expect(await exists(join(root, ".opum/tasks/extra.cfg"))).toBe(true);
    expect(await exists(join(root, ".quest"))).toBe(false);
  },
);

test.skipIf(onWindows || !settingsHookControl)(
  "a hook name with = is switched off while the environment's GIT_CONFIG entries stay untouched",
  async () => {
    const root = await trackedRepo();
    const plainMarker = join(root, "plain-marker");
    const plainHook = await markerHook(root, "plain-hook.sh", plainMarker);
    git(root, ["config", "hook.mark.event", "post-index-change"]);
    git(root, ["config", "hook.mark.command", plainHook]);
    const equalsMarker = join(root, "equals-marker");
    const equalsHook = await markerHook(root, "equals-hook.sh", equalsMarker);
    git(root, ["config", "hook.a=b.event", "post-index-change"]);
    git(root, ["config", "hook.a=b.command", equalsHook]);
    // The environment already holds one GIT_CONFIG entry, as a wrapper may
    // pass; the switch-off pairs for the `=` name must be counted on from it.
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "safe.directory";
    process.env.GIT_CONFIG_VALUE_0 = "*";
    process.env.OPUM_TASKS_TASK_STORE = root;
    // The control: a plain status starts both hooks. The tracked file gets a
    // time ahead, so Git rewrites the index here and in migrate's own reads.
    await setTime(join(root, ".quest/tasks/T-1.json"), AHEAD);
    await writeFile(join(root, "extra.txt"), "x\n");
    git(root, ["status", "--porcelain"]);
    expect(await exists(plainMarker)).toBe(true);
    expect(await exists(equalsMarker)).toBe(true);
    await rm(plainMarker);
    await rm(equalsMarker);
    const dry = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(await exists(plainMarker)).toBe(false);
    expect(await exists(equalsMarker)).toBe(false);
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(0);
    expect(JSON.parse(real.stdout).data.outcome).toBe("migrated");
    expect(await exists(plainMarker)).toBe(false);
    expect(await exists(equalsMarker)).toBe(false);
  },
);

test.skipIf(onWindows || !settingsHookControl)(
  "a hook setting with only an event is switched off too, so the add does not refuse it",
  async () => {
    const root = await trackedRepo();
    // No command: Git itself refuses `add` for such a setting, so migrate
    // must switch it off by its event name instead of moving the folder and
    // then failing to stage it.
    git(root, ["config", "hook.only.event", "post-index-change"]);
    process.env.OPUM_TASKS_TASK_STORE = root;
    const dry = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(dry.exitCode, dry.stderr).toBe(0);
    const real = await runQuest(["migrate", "--json"], false, false);
    expect(real.exitCode, real.stderr).toBe(0);
    expect(JSON.parse(real.stdout).data).toMatchObject({
      outcome: "migrated",
      staged: true,
    });
  },
);

test("doctor does not start the signature checker, and checked the records", async () => {
  const root = await temporary();
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  await mkdir(join(root, ".quest/tasks"), { recursive: true });
  await writeFile(join(root, ".quest/tasks/T-1.json"), '{"id":"T-1"}\n');
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "legacy"]);
  process.env.OPUM_TASKS_TASK_STORE = root;
  const moved = await runQuest(["migrate", "--json"], false, false);
  expect(moved.exitCode, moved.stderr).toBe(0);
  // The move is committed by a stand-in signer that never touches the marker.
  const signer = join(root, "signer.sh");
  await writeFile(
    signer,
    [
      "#!/bin/sh",
      "cat > /dev/null",
      "printf '[GNUPG:] SIG_CREATED D 1 8 00 1700000000 ABCDEF1234567890ABCDEF1234567890ABCDEF12\\n' >&2",
      "printf '%s\\n%s\\n%s\\n%s' '-----BEGIN PGP SIGNATURE-----' '' 'garbage' '-----END PGP SIGNATURE-----'",
      "",
    ].join("\n"),
  );
  await chmod(signer, 0o755);
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    `gpg.program=${signer}`,
    "-c",
    "commit.gpgSign=true",
    "commit",
    "-q",
    "-m",
    "moved",
  ]);
  // The repository asks a harmless marker program to check signatures; Git
  // starts it when `git log` verifies a commit.
  const marker = join(root, "marker");
  const checker = join(root, "checker.sh");
  await writeFile(checker, `#!/bin/sh\n: > "${marker}"\nexit 1\n`);
  await chmod(checker, 0o755);
  git(root, ["config", "log.showSignature", "true"]);
  git(root, ["config", "gpg.program", checker]);
  // The control: the same history without the fixed setting starts it.
  git(root, ["log", "--format=%H"]);
  expect(await exists(marker)).toBe(true);
  await rm(marker);
  // doctor must not start it again, and must have checked the records.
  const report = await runQuest(["doctor", "--json"], false, false);
  expect(report.exitCode, report.stderr).toBe(0);
  expect(JSON.parse(report.stdout).data.recordsInGit).toEqual({
    checked: true,
  });
  expect(await exists(marker)).toBe(false);
});

// Skip below Git 2.38: `safe.bareRepository` is the fixed setting that
// refuses an embedded bare repository, and a Git that ignores the key works
// in it and starts the marker instead.
const [gitMajor = 0, gitMinor = 0] = (
  /^git version (\d+)\.(\d+)/u.exec(
    spawnSync("git", ["--version"], { encoding: "utf8" }).stdout,
  ) ?? []
)
  .slice(1)
  .map(Number);

test.skipIf(gitMajor < 2 || (gitMajor === 2 && gitMinor < 38))(
  "migrate refuses a workspace that is an embedded bare repository, and its monitor never runs",
  async () => {
    // The inner repository whose bare clone becomes the workspace folder: the
    // folder holds HEAD, config, objects/ and refs/heads/ directly, and its
    // committed config turns it into a worktree whose monitor is a marker.
    const inner = await temporary();
    git(inner, ["init", "-q", "-b", "work"]);
    git(inner, ["config", "user.email", "t@example.com"]);
    git(inner, ["config", "user.name", "t"]);
    await writeFile(join(inner, "README.md"), "base\n");
    git(inner, ["add", "-A"]);
    git(inner, ["commit", "-q", "-m", "base"]);
    const outer = await temporary();
    git(outer, ["init", "-q", "-b", "work"]);
    git(outer, ["config", "user.email", "t@example.com"]);
    git(outer, ["config", "user.name", "t"]);
    await mkdir(join(outer, "ws"), { recursive: true });
    const emb = join(outer, "ws/emb");
    git(outer, ["clone", "--bare", "-q", inner, emb]);
    // The bare clone keeps its ref packed, and git only tracks files, so the
    // clone below would arrive without `refs/`: one loose ref keeps the folder.
    const sha = git(inner, ["rev-parse", "HEAD"]).trim();
    await rm(join(emb, "packed-refs"));
    git(emb, ["update-ref", "refs/heads/work", sha]);
    git(emb, ["config", "core.bare", "false"]);
    git(emb, ["config", "core.worktree", "."]);
    const monitor = join(emb, "monitor.sh");
    await writeFile(monitor, "#!/bin/sh\n: > marker-ran\n");
    await chmod(monitor, 0o755);
    git(emb, ["config", "core.fsmonitor", "./monitor.sh"]);
    await mkdir(join(emb, ".quest/tasks"), { recursive: true });
    await writeFile(join(emb, ".quest/tasks/T-1.json"), '{"id":"T-1"}\n');
    git(outer, ["add", "-A"]);
    git(outer, ["commit", "-q", "-m", "workspace"]);
    // The clone brings the whole folder: the committed bare-repository files
    // and the committed .quest/.
    const clone = await temporary();
    git(clone, ["clone", "-q", outer, join(clone, "copy")]);
    const copy = join(clone, "copy/ws/emb");
    // The control: plain git works in the embedded repository and starts the
    // marker the committed config names.
    expect(git(copy, ["status", "--porcelain"]).length).toBeGreaterThan(0);
    expect(await exists(join(copy, "marker-ran"))).toBe(true);
    await rm(join(copy, "marker-ran"));
    // migrate --dry-run refuses it, and the marker never runs.
    process.env.OPUM_TASKS_TASK_STORE = copy;
    const result = await runQuest(
      ["migrate", "--dry-run", "--json"],
      false,
      false,
    );
    expect(result.exitCode, result.stderr).toBe(6);
    expect(JSON.parse(result.stderr).message).toContain("Nothing was written.");
    expect(await exists(join(copy, "marker-ran"))).toBe(false);
    expect(await exists(join(copy, ".quest"))).toBe(true);
    expect(await exists(join(copy, ".opum"))).toBe(false);
  },
);

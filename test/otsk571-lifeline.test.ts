import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armLifeline } from "../src/cli/lifeline.ts";

/**
 * OTSK-571 / DEC-282 (a2) item 2, (a20), (a21): when the wrapper dies by SIGKILL
 * the native, and everything it spawned, goes with it. The "native" here is a
 * Bun fixture that arms the real armLifeline() and then blocks in a synchronous
 * spawn (the git-under-spawnSync case) with, optionally, a detached child of its
 * own. Every scenario has a pre-change control in the SAME harness: the wrapper
 * with the lifeline switched off, whose descendants must SURVIVE (a21: a kill
 * test's control must survive, or the harness itself may be doing the killing).
 */

const root = join(import.meta.dir, "..");
const wrapperSource = join(root, "bin", "opum-tasks.cjs");
const lifelineSource = join(root, "src", "cli", "lifeline.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const posix = process.platform !== "win32";
const haveScript = posix && Bun.which("script") !== null;

function alive(pid: number): boolean {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();
  // A zombie is dead for this purpose: it waits only on a reaper.
  return state !== "" && !state.startsWith("Z");
}

async function readPid(path: string): Promise<number | undefined> {
  try {
    const n = Number.parseInt(await readFile(path, "utf8"), 10);
    return Number.isNaN(n) ? undefined : n;
  } catch {
    return undefined;
  }
}

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
  ms = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

type Rig = { dir: string; wrapper: string };

/** A wrapper copy beside a fake platform package whose native is the Bun
 * fixture. `lifeline` false patches the arming flag off: the pre-change shape. */
async function rig(
  lifeline: boolean,
  detached: boolean,
  late = false,
): Promise<Rig> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "otsk571-")));
  await mkdir(join(dir, "bin"), { recursive: true });
  const wrapper = join(dir, "bin", "opum-tasks.cjs");
  if (lifeline) await copyFile(wrapperSource, wrapper);
  else {
    const text = await readFile(wrapperSource, "utf8");
    const patched = text.replace(
      'const lifelineArmed = platform !== "win32";',
      "const lifelineArmed = false;",
    );
    if (patched === text) throw new Error("control patch did not apply");
    await writeFile(wrapper, patched);
  }
  const pkg = join(
    dir,
    "node_modules",
    "@opum-ai",
    `tasks-${process.platform}-${process.arch}`,
  );
  await mkdir(join(pkg, "bin"), { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({ name: "fake", version: "0.0.0" }),
  );
  const fixture = join(dir, "native.ts");
  await writeFile(
    fixture,
    `import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { armLifeline } from ${JSON.stringify(lifelineSource)};
const dir = ${JSON.stringify(dir)};
writeFileSync(dir + "/mode.txt", String(process.env.OPUM_TASKS_LIFELINE ?? "").split(":")[1] ?? "unarmed");
// B2: the wrapper can die while the rest of the import graph is still loading.
// The delay stands in for that window; armLifeline() then runs late.
if (${late}) {
  writeFileSync(dir + "/native.pid", String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
}
armLifeline();
writeFileSync(dir + "/native.pid", String(process.pid));
if (${detached}) {
  spawn("sh", ["-c", "echo $$ > " + dir + "/detached.pid; exec sleep 300"], { detached: true, stdio: "ignore" }).unref();
}
spawnSync("sh", ["-c", "echo $$ > " + dir + "/sync.pid; exec sleep 300"]);
`,
  );
  const native = join(pkg, "bin", "opum-tasks");
  await writeFile(
    native,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)}\n`,
  );
  await chmod(native, 0o755);
  return { dir, wrapper };
}

type How = "pid" | "group" | "shared";

/** Start the wrapper in the given way, wait for the native's descendants, kill
 * the wrapper with SIGKILL, and report which of them survived. */
async function scenario(
  how: How,
  lifeline: boolean,
  detached: boolean,
  late = false,
): Promise<{ survivors: string[]; started: string[]; callerAlive: boolean }> {
  const { dir, wrapper } = await rig(lifeline, detached, late);
  const names = late
    ? ["native"]
    : ["native", "sync", ...(detached ? ["detached"] : [])];
  const pids = new Map<string, number>();
  let outer: ReturnType<typeof spawn> | undefined;
  try {
    let wrapperPid: number;
    if (how === "shared") {
      const inner = `echo $$ > ${JSON.stringify(join(dir, "caller.pid"))}; node ${JSON.stringify(wrapper)} & echo $! > ${JSON.stringify(join(dir, "wrapper.pid"))}; wait; sleep 9`;
      const argv =
        process.platform === "linux"
          ? ["script", "-qec", inner, "/dev/null"]
          : ["script", "-q", "/dev/null", "sh", "-c", inner];
      // The sh stays session leader after the wrapper dies (valid pty form);
      // with the wrapper as leader the hangup would do the killing instead.
      outer = spawn(argv[0] as string, argv.slice(1), { stdio: "ignore" });
      wrapperPid = await waitFor("wrapper pid", () =>
        readPid(join(dir, "wrapper.pid")),
      );
    } else {
      outer = spawn("node", [wrapper], {
        stdio: "ignore",
        detached: how === "group",
      });
      wrapperPid = outer.pid as number;
    }
    for (const name of names)
      pids.set(
        name,
        await waitFor(`${name} pid`, () => readPid(join(dir, `${name}.pid`))),
      );
    // The shared scenarios are only meaningful if the native really ran in the
    // caller's group (a tty on fds 0-2), and the own ones only if it did not.
    if (lifeline)
      expect(await readFile(join(dir, "mode.txt"), "utf8")).toBe(
        how === "shared" ? "shared" : "own",
      );
    for (const [name, pid] of pids)
      expect(alive(pid), `${name} before`).toBe(true);
    if (how === "group") process.kill(-wrapperPid, "SIGKILL");
    else process.kill(wrapperPid, "SIGKILL");
    const deadline = Date.now() + (lifeline ? 6_000 : 1_500);
    while (Date.now() < deadline) {
      if ([...pids.values()].every((pid) => !alive(pid))) break;
      await sleep(50);
    }
    const survivors = [...pids].filter(([, pid]) => alive(pid)).map(([n]) => n);
    // C4: in shared mode the caller's own shell must outlive the reap, which
    // guards against a future kill(-pid) reaching the caller's group.
    const callerPid = await readPid(join(dir, "caller.pid"));
    const callerAlive = callerPid === undefined ? true : alive(callerPid);
    return { survivors, started: names, callerAlive };
  } finally {
    const stray = await readPid(join(dir, "sync.pid"));
    if (stray !== undefined) pids.set("stray-sync", stray);
    for (const pid of pids.values()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    try {
      if (outer?.pid) process.kill(outer.pid, "SIGKILL");
    } catch {}
    await rm(dir, { recursive: true, force: true });
  }
}

const SHARED_LOOPS = 10;

for (const how of ["pid", "group"] as const) {
  for (const detached of [false, true]) {
    const label = `${detached ? "with a detached child, " : ""}own group, wrapper ${how === "pid" ? "SIGKILL" : "group SIGKILL"}`;
    test.skipIf(!posix)(
      `CONTROL (no lifeline), ${label}: descendants survive`,
      async () => {
        const r = await scenario(how, false, detached);
        expect(r.survivors).toContain("sync");
        if (detached) expect(r.survivors).toContain("detached");
      },
      30_000,
    );
    test.skipIf(!posix)(
      `lifeline, ${label}: nothing survives`,
      async () => {
        for (let i = 0; i < 3; i++) {
          const r = await scenario(how, true, detached);
          expect(r.survivors, `iteration ${i}`).toEqual([]);
        }
      },
      60_000,
    );
  }
}

for (const detached of [false, true]) {
  const label = `${detached ? "with a detached child, " : ""}shared group (pty), wrapper SIGKILL`;
  test.skipIf(!haveScript)(
    `CONTROL (no lifeline), ${label}: descendants survive`,
    async () => {
      const r = await scenario("shared", false, detached);
      expect(r.survivors).toContain("sync");
      if (detached) expect(r.survivors).toContain("detached");
    },
    30_000,
  );
  test.skipIf(!haveScript)(
    `lifeline, ${label}: nothing survives, ${SHARED_LOOPS} times`,
    async () => {
      const failures: string[] = [];
      for (let i = 0; i < SHARED_LOOPS; i++) {
        const r = await scenario("shared", true, detached);
        if (r.survivors.length > 0)
          failures.push(`#${i}: ${r.survivors.join(",")}`);
        if (!r.callerAlive)
          failures.push(`#${i}: the caller shell did not survive`);
      }
      expect(failures).toEqual([]);
    },
    180_000,
  );
}

test.skipIf(!posix)(
  "CONTROL (no lifeline), wrapper killed during the import window: the native survives",
  async () => {
    const r = await scenario("pid", false, false, true);
    expect(r.survivors).toContain("native");
  },
  30_000,
);

test.skipIf(!posix)(
  "lifeline, wrapper killed BEFORE armLifeline() runs (the import window): the native still dies",
  async () => {
    for (let i = 0; i < 3; i++) {
      const r = await scenario("pid", true, false, true);
      expect(r.survivors, `iteration ${i}`).toEqual([]);
    }
  },
  60_000,
);

test("armLifeline does not arm on a wrong parent pid, a bad value, or win32, and always deletes the variable", () => {
  const cases: Array<[string | undefined, number, string]> = [
    ["123:own", 456, "linux"],
    ["123:bogus", 123, "linux"],
    ["garbage", 123, "linux"],
    [undefined, 123, "linux"],
    ["123:own", 123, "win32"],
  ];
  for (const [value, ppid, platform] of cases) {
    const env: NodeJS.ProcessEnv = {};
    if (value !== undefined) env.OPUM_TASKS_LIFELINE = value;
    expect(armLifeline(env, ppid, platform)).toBe(false);
    expect("OPUM_TASKS_LIFELINE" in env).toBe(false);
  }
});

test.skipIf(!posix)(
  "a normal run through the wrapper exits with the native's code promptly",
  async () => {
    const { dir, wrapper } = await rig(true, false);
    try {
      await writeFile(
        join(
          dir,
          "node_modules",
          "@opum-ai",
          `tasks-${process.platform}-${process.arch}`,
          "bin",
          "opum-tasks",
        ),
        "#!/bin/sh\nexit 3\n",
      );
      const started = Date.now();
      const result = spawnSync("node", [wrapper], {
        input: "",
        timeout: 5_000,
      });
      expect(result.status).toBe(3);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

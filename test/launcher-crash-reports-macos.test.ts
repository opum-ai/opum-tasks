import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The programs send no crash reports: a forced crash of the compiled program on macOS, in a
 * pseudo-terminal. A stand-in `curl` that only records is the only `curl` on PATH, and the whole run
 * is denied the network, so nothing can leave the machine, whatever the launcher does. A stand-in
 * `git` ends the program that started it with SIGSEGV. Started directly, the program must attempt a
 * report: without that control an empty record would say nothing.
 */

const ROOT = join(import.meta.dir, "..");
const MAC = process.platform === "darwin";
const NO_NETWORK = "(version 1)(allow default)(deny network*)";
// Stays in the terminal until the record is there or the given tenths of a second have passed:
// closing the terminal at once would end the stand-in before it records.
const HOLD = `record="$1"; turns="$2"; shift 2
"$@"
while [ ! -e "$record" ] && [ "$turns" -gt 0 ]; do /bin/sleep 0.1; turns=$((turns - 1)); done`;

// Retried: a process that has just ended can still hold a folder.
async function remove(folder: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt > 10) throw error;
      await Bun.sleep(250 * attempt);
    }
  }
}

let work: string;
let program: string;

describe.skipIf(!MAC)("a crash of the compiled program sends no report", () => {
  beforeAll(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "crash-report-")));
    program = join(work, "program");
    const built = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "src/cli/main.ts",
        `--outfile=${program}`,
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(built.exitCode).toBe(0);
    expect(existsSync(program)).toBe(true);
  }, 180_000);

  afterAll(() => remove(work), 60_000);

  function end(id: number) {
    try {
      process.kill(id, "SIGKILL");
    } catch {
      // It has already ended.
    }
  }

  async function crash(
    through: "nothing" | "launcher" | "alias",
    set: Record<string, string>,
  ) {
    const run = realpathSync(mkdtempSync(join(work, "run-")));
    const fake = join(run, "fake");
    const project = join(run, "project");
    const modules = join(run, "node_modules", "@opum-ai");
    const platform = join(modules, `tasks-darwin-${process.arch}`);
    for (const folder of [
      fake,
      project,
      join(platform, "bin"),
      join(modules, "tasks", "bin"),
      join(modules, "quest", "bin"),
    ]) {
      mkdirSync(folder, { recursive: true });
    }

    const reports = join(run, "reports");
    const crashes = join(run, "crashes");
    const stand = (name: string, body: string) => {
      writeFileSync(join(fake, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(fake, name), 0o755);
    };
    stand("curl", `echo "$*" >> '${reports}'`);
    // `exec`, so the recorded id is the one process this leaves behind.
    const left = join(run, "left");
    stand(
      "git",
      `echo crash >> '${crashes}'\necho $$ >> '${left}'\nkill -SEGV $PPID\nexec /bin/sleep 30`,
    );

    writeFileSync(join(platform, "package.json"), "{}");
    symlinkSync(program, join(platform, "bin", "opum-tasks"));
    const launcher = join(modules, "tasks", "bin", "opum-tasks.cjs");
    copyFileSync(join(ROOT, "bin", "opum-tasks.cjs"), launcher);
    const alias = join(modules, "quest", "bin", "quest.cjs");
    copyFileSync(join(ROOT, "npm", "quest-alias", "bin", "quest.cjs"), alias);
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH");
    const command =
      through === "nothing"
        ? [join(platform, "bin", "opum-tasks")]
        : [node, through === "alias" ? alias : launcher];

    let screen = "";
    const decoder = new TextDecoder();
    const turns = through === "nothing" ? "100" : "20";
    const child = Bun.spawn(
      [
        "/usr/bin/sandbox-exec",
        "-p",
        NO_NETWORK,
        "/bin/sh",
        "-c",
        HOLD,
        "hold",
        reports,
        turns,
        ...command,
        "task",
        "list",
      ],
      {
        cwd: project,
        env: { PATH: fake, HOME: run, ...set },
        terminal: {
          data: (_terminal, data) => {
            screen += decoder.decode(data, { stream: true });
          },
        },
      },
    );
    try {
      await child.exited;
      // Without these a run that never crashed would pass for one that sent nothing.
      expect(existsSync(crashes)).toBe(true);
      expect(screen).toContain("Bun has crashed");
      return existsSync(reports) ? readFileSync(reports, "utf8") : "";
    } finally {
      // The terminal made the shell the leader of its own process group.
      end(-child.pid);
      if (existsSync(left)) {
        for (const id of readFileSync(left, "utf8").split("\n")) {
          if (id !== "") end(Number(id));
        }
      }
      child.terminal?.close();
    }
  }

  test("control: started directly, the program attempts a report", async () => {
    expect(await crash("nothing", {})).toContain("bun.report");
  }, 60_000);

  const settings: [string, Record<string, string>][] = [
    ["nothing set", {}],
    [
      "BUN_CRASH_REPORT_URL set",
      { BUN_CRASH_REPORT_URL: "http://127.0.0.1:9" },
    ],
    ["BUN_ENABLE_CRASH_REPORTING=1 set", { BUN_ENABLE_CRASH_REPORTING: "1" }],
  ];
  for (const through of ["launcher", "alias"] as const) {
    for (const [label, set] of settings) {
      test(`through the ${through}, with ${label}: no attempt`, async () => {
        expect(await crash(through, set)).toBe("");
      }, 60_000);
    }
  }
});

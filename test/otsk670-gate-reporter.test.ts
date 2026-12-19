import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createGateReporter } from "../scripts/qualification/gate-reporter.mjs";
import {
  STDOUT_TAIL_CHARS,
  stdoutTail,
} from "../scripts/qualification/stdout-tail.mjs";

/**
 * OTSK-670 (N1): command/record/attempt live in the side-effect-free
 * gate-reporter module, so a passing gate's report entry (including its
 * bounded stdout tail, OTSK-667) and a failing gate's entry are asserted
 * behaviourally rather than through a source-text pin on prepublish.mjs.
 */

test("a passing gate records its command and full stdout tail, and returns stdout", async () => {
  const reporter = createGateReporter({ root: import.meta.dir });
  const args = [
    "-e",
    'console.log("first gate line"); console.log("second gate line")',
  ];
  const stdout = await reporter.command("probe", process.execPath, args);
  expect(stdout).toBe("first gate line\nsecond gate line\n");
  expect(reporter.report).toEqual([
    {
      name: "probe",
      status: "passed",
      detail: {
        command: [process.execPath, ...args].join(" "),
        stdoutTail: "first gate line\nsecond gate line\n",
        stdoutLinesOmitted: 0,
      },
    },
  ]);
});

test("a gate child sees OPUM_TASKS_AGENT_PLUGINS=off even when the parent sets another value", async () => {
  const previous = process.env.OPUM_TASKS_AGENT_PLUGINS;
  process.env.OPUM_TASKS_AGENT_PLUGINS = "on";
  try {
    const reporter = createGateReporter({ root: import.meta.dir });
    const stdout = await reporter.command("env", process.execPath, [
      "-e",
      "process.stdout.write(String(process.env.OPUM_TASKS_AGENT_PLUGINS))",
    ]);
    expect(stdout).toBe("off");
  } finally {
    if (previous === undefined) delete process.env.OPUM_TASKS_AGENT_PLUGINS;
    else process.env.OPUM_TASKS_AGENT_PLUGINS = previous;
  }
});

test("a passing gate with long stdout records the bounded tail and the omitted line count", async () => {
  const reporter = createGateReporter({ root: import.meta.dir });
  const lines = Array.from(
    { length: 300 },
    (_, index) => `line ${index} ${"x".repeat(24)}`,
  );
  const full = `${lines.join("\n")}\n`;
  const stdout = await reporter.command("long", process.execPath, [
    "-e",
    `process.stdout.write(${JSON.stringify(full)})`,
  ]);
  expect(stdout).toBe(full);
  expect(stdout.length).toBeGreaterThan(STDOUT_TAIL_CHARS);
  const [entry] = reporter.report;
  expect(entry?.name).toBe("long");
  expect(entry?.status).toBe("passed");
  const detail = entry?.detail as {
    stdoutTail?: string;
    stdoutLinesOmitted?: number;
  };
  expect(detail.stdoutTail).toBe(stdoutTail(full).stdoutTail);
  expect(detail.stdoutLinesOmitted).toBe(stdoutTail(full).stdoutLinesOmitted);
  expect(detail.stdoutLinesOmitted).toBeGreaterThan(0);
  expect(detail.stdoutTail?.length).toBeLessThanOrEqual(STDOUT_TAIL_CHARS);
  expect(detail.stdoutTail?.startsWith("line ")).toBe(true);
  expect(detail.stdoutTail?.endsWith(lines[lines.length - 1] + "\n")).toBe(
    true,
  );
});

test("a failing gate records exitCode and trimmed output, then rethrows", async () => {
  const reporter = createGateReporter({ root: import.meta.dir });
  const args = [
    "-e",
    'process.stderr.write("bad gate\\n"); process.stdout.write("partial out\\n"); process.exit(3)',
  ];
  let failure: unknown;
  try {
    await reporter.command("broken", process.execPath, args);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(reporter.report).toHaveLength(1);
  const [entry] = reporter.report;
  expect(entry?.status).toBe("failed");
  expect(entry?.detail).toEqual({
    command: [process.execPath, ...args].join(" "),
    exitCode: 3,
    stderr: "bad gate",
    stdout: "partial out",
  });
});

test("attempt records a failure and keeps going", async () => {
  const reporter = createGateReporter({ root: import.meta.dir });
  await reporter.attempt(() =>
    reporter.command("broken", process.execPath, ["-e", "process.exit(2)"]),
  );
  await reporter.attempt(() =>
    reporter.command("fine", process.execPath, ["-e", "process.exit(0)"]),
  );
  expect(reporter.report.map((entry) => [entry.name, entry.status])).toEqual([
    ["broken", "failed"],
    ["fine", "passed"],
  ]);
});

test("prepublish.mjs delegates command/record/attempt to the side-effect-free module", async () => {
  const source = await readFile(
    join(import.meta.dir, "..", "scripts", "qualification", "prepublish.mjs"),
    "utf8",
  );
  expect(source).toContain(
    'import { createGateReporter } from "./gate-reporter.mjs";',
  );
  expect(source).toContain(
    "const { report, record, command, attempt } = createGateReporter({ root });",
  );
  expect(source).not.toMatch(
    /^\s*(?:async\s+)?function\s+(?:record|command|attempt)\s*\(/m,
  );
});

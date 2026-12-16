import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  STDOUT_TAIL_CHARS,
  stdoutTail,
} from "../scripts/qualification/stdout-tail.mjs";

test("stdoutTail returns a short stdout whole and drops no lines", () => {
  const text =
    "node-tar oracle runtime gate: CI, asserting Node major 24 (saw v24.22.3)\n";
  expect(stdoutTail(text)).toEqual({
    stdoutTail: text,
    stdoutLinesOmitted: 0,
  });
});

test("stdoutTail keeps the last bounded chars at a line boundary and counts the lines dropped", () => {
  const lines = Array.from(
    { length: 400 },
    (_, index) => `line ${index} ${"x".repeat(24)}\n`,
  );
  const text = lines.join("");
  expect(text.length).toBeGreaterThan(STDOUT_TAIL_CHARS);
  const { stdoutTail: tail, stdoutLinesOmitted } = stdoutTail(text);
  expect(tail.length).toBeLessThanOrEqual(STDOUT_TAIL_CHARS);
  expect(tail.length).toBeGreaterThan(0);
  expect(text.endsWith(tail)).toBe(true);
  // The tail starts at a line boundary, never mid-line.
  expect(tail.startsWith("line ")).toBe(true);
  const omitted = text.slice(0, text.length - tail.length);
  expect(omitted.endsWith("\n")).toBe(true);
  expect(stdoutLinesOmitted).toBe(omitted.split("\n").length - 1);
  expect(stdoutLinesOmitted).toBeGreaterThan(0);
});

test("a passing gate's report carries its stdout tail (OTSK-667)", async () => {
  const source = await readFile(
    join(import.meta.dir, "..", "scripts", "qualification", "prepublish.mjs"),
    "utf8",
  );
  // The passed record spreads the bounded tail onto the gate's report entry;
  // without it the job log shows only the command and a passing gate's stdout
  // (the node-tar oracle runtime line) never reaches the reader.
  expect(source).toMatch(
    /record\(name, "passed", \{\s*command: \[executable, \.\.\.argv\]\.join\(" "\),\s*(?:\/\/[^\n]*\n\s*)*\.\.\.stdoutTail\(result\.stdout\),\s*\}\);/,
  );
  // Failure detail is unchanged: it still records the full stdout/stderr.
  expect(source).toContain('stdout: String(error.stdout ?? "").trim(),');
});

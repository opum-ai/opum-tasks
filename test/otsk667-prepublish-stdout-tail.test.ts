import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  STDOUT_TAIL_CHARS,
  stdoutTail,
} from "../scripts/qualification/stdout-tail.mjs";

test("stdoutTail returns a short stdout whole and drops no lines", () => {
  // A neutral fixture: a failing run prints this source, so it must not hold
  // the evidence string the landing check greps for (N3).
  const text = "first gate line\nsecond gate line\n";
  expect(stdoutTail(text)).toEqual({
    stdoutTail: text,
    stdoutLinesOmitted: 0,
  });
});

test("stdoutTail handles the empty, exactly-limit and limit+1 windows", () => {
  expect(stdoutTail("")).toEqual({ stdoutTail: "", stdoutLinesOmitted: 0 });
  const exact = "x".repeat(STDOUT_TAIL_CHARS);
  expect(stdoutTail(exact)).toEqual({
    stdoutTail: exact,
    stdoutLinesOmitted: 0,
  });
  // limit+1 chars with "\n" at both ends: the only usable boundary is the
  // newline just before the window, so the tail keeps the window minus that
  // first newline. The old slice(-limit) logic returned "" for this.
  const leading = `\n${"x".repeat(STDOUT_TAIL_CHARS - 1)}\n`;
  expect(stdoutTail(leading)).toEqual({
    stdoutTail: `${"x".repeat(STDOUT_TAIL_CHARS - 1)}\n`,
    stdoutLinesOmitted: 1,
  });
  // A limit+1 window that is all newlines (N1).
  const newlines = "\n".repeat(STDOUT_TAIL_CHARS + 1);
  expect(stdoutTail(newlines)).toEqual({
    stdoutTail: "\n".repeat(STDOUT_TAIL_CHARS),
    stdoutLinesOmitted: 1,
  });
});

test("stdoutTail keeps an overlong line that ends in a newline", () => {
  const text = `a\n${"x".repeat(STDOUT_TAIL_CHARS + 500)}\n`;
  expect(stdoutTail(text)).toEqual({
    stdoutTail: `${"x".repeat(STDOUT_TAIL_CHARS - 1)}\n`,
    stdoutLinesOmitted: 2,
  });
});

test("stdoutTail falls back mid-line for an overlong line with no trailing newline", () => {
  const text = `a\n${"x".repeat(STDOUT_TAIL_CHARS + 500)}`;
  expect(stdoutTail(text)).toEqual({
    stdoutTail: "x".repeat(STDOUT_TAIL_CHARS),
    // "a" plus the partial overlong line: the fallback counts it as omitted.
    stdoutLinesOmitted: 2,
  });
});

test("stdoutTail treats CRLF line endings as line boundaries", () => {
  const lines = Array.from({ length: 500 }, (_, index) => `line ${index}\r\n`);
  const text = lines.join("");
  expect(text.length).toBeGreaterThan(STDOUT_TAIL_CHARS);
  // 500 lines total, window 4000 chars = exactly the last 400 lines: the
  // window starts on a line boundary, and the newline just before it (start-1)
  // is the one `cut` must find.
  expect(stdoutTail(text)).toEqual({
    stdoutTail: lines.slice(100).join(""),
    stdoutLinesOmitted: 100,
  });
  const { stdoutTail: tail, stdoutLinesOmitted } = stdoutTail(text);
  expect(tail.length).toBeLessThanOrEqual(STDOUT_TAIL_CHARS);
  expect(tail.startsWith("line ")).toBe(true);
  expect(tail.endsWith("\r\n")).toBe(true);
  const omitted = text.slice(0, text.length - tail.length);
  expect(omitted.endsWith("\n")).toBe(true);
  expect(stdoutLinesOmitted).toBe(omitted.split("\n").length - 1);
  expect(stdoutLinesOmitted).toBeGreaterThan(0);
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

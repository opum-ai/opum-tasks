import { afterAll, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * A link that cannot be read, as the Windows store makes them, simulated: the file system is
 * mocked and the lookup is loaded as on Windows.
 */

const unreadable = new Set<string>();
const real = { ...fs };
mock.module("node:fs", () => ({
  ...real,
  readlinkSync: (path: string) => {
    if (unreadable.has(path)) throw new Error("made up: cannot be read");
    return real.readlinkSync(path);
  },
}));

async function loadAsWindows() {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const specifier = "../src/ports/process/start-program.ts?simulated-windows";
    return (await import(
      specifier
    )) as typeof import("../src/ports/process/start-program.ts");
  } finally {
    Object.defineProperty(process, "platform", platform as PropertyDescriptor);
  }
}

const made: string[] = [];
afterAll(() => {
  unreadable.clear();
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
  "a link that cannot be read is judged by where it lies and where it leads",
  async () => {
    const { findProgram } = await loadAsWindows();
    const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-link-"));
    made.push(base);
    const file = (...parts: string[]): string => {
      const path = join(base, ...parts);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
      chmodSync(path, 0o755);
      return path;
    };
    const home = join(base, "users", "me");
    const project = join(home, "project");
    mkdirSync(join(project, ".git"), { recursive: true });

    const hit = (folder: string, target: string): string | null => {
      mkdirSync(join(base, folder), { recursive: true });
      const path = join(base, folder, "tool.EXE");
      symlinkSync(target, path);
      unreadable.add(path);
      const env = { PATH: join(base, folder), PATHEXT: ".EXE" };
      return findProgram("tool", env, "win32", {
        startFolder: project,
        home,
      });
    };

    const outside = file("apps", "tool.EXE");
    expect(hit("outside-link", outside)).toBe(
      join(base, "outside-link", "tool.EXE"),
    );
    expect(hit(join("users", "me", "project", "bin"), outside)).toBeNull();
    expect(
      hit("link-to-project", file("users", "me", "project", "tool.EXE")),
    ).toBeNull();
  },
);

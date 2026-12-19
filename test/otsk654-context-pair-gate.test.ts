import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  breakingBumpProblems,
  LORE,
  readLoreChangelog,
} from "../scripts/check-breaking-bump.mjs";

/**
 * OTSK-654. The pair gate read `opum-ai/lore-cli`, frozen since the 2026-12
 * rebrand, so it answered about a repository nobody updates. These tests pin
 * the peer to `opum-ai/opum-context@dev` and draw their cases from the REAL
 * Context CHANGELOG: the fixture is the `## [Unreleased]` and `## [1.0.0]`
 * section captured verbatim from
 * `opum-ai/opum-context@5da7d35bb0c90000a79dc2c6c6df1fdbb1ebfee1`
 * (opum-ai/opum-context#77 head) on 2026-12-11. Its sha256 is asserted, so an
 * edit to the fixture is caught rather than silently changing what these tests
 * mean.
 *
 * These run offline. The reader's real repository and ref are pinned by the
 * argument assertions below; the live read (the gate naming Context and the
 * commit its ref resolved to) is the CLI's own `--pair` run recorded in the
 * PR evidence, because a network read in the required source gate would make
 * it flaky.
 */

const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "otsk654",
  "context-changelog-1.0.0-section.md",
);

// sha256 of the fixture exactly as captured (see the docblock).
const CAPTURED_SHA256 =
  "6a012b711aad444c19b633f01ba0bba4d16a27c7b7945f4343470efd6fa40888";

// The fixture stops after the 1.0.0 section. The two headings after it give
// the parser the `previous` version it compares against; the 0.15.1 body is
// not needed, so it is not reproduced.
const TAIL = [
  "## History: lore (0.15.1 and earlier)",
  "",
  "## [0.15.1] - 2026-11-21",
  "",
  "- Released.",
  "",
].join("\n");

async function realChangelog() {
  const text = await readFile(FIXTURE, "utf8");
  return `${text}\n${TAIL}`;
}

test("the pair gate's peer is opum-ai/opum-context on its dev branch", () => {
  expect(LORE.repository).toBe("opum-ai/opum-context");
  expect(LORE.ref).toBe("dev");
});

test("the fixture is the real Context 1.0.0 text, captured at opum-ai/opum-context@5da7d35b", async () => {
  const text = await readFile(FIXTURE, "utf8");
  // Positive control: this is the captured bytes, not a lookalike. A change to
  // the fixture must re-capture and re-pin it, not drift.
  expect(createHash("sha256").update(text).digest("hex")).toBe(CAPTURED_SHA256);
  expect(text).toContain("## [1.0.0] - 2026-12-11");
  expect(text).toContain("## [Unreleased]");
  expect(text).toContain("OCTX-827");
  expect(text).not.toMatch(/^###\s.*\(breaking\)/im);
});

test("the clean real Context 1.0.0 section passes, and the gate read it as the notes source (green)", async () => {
  const result = breakingBumpProblems(await realChangelog(), "1.0.0", {
    name: "opum-ai/opum-context's CHANGELOG.md",
  });
  expect(result.problems).toEqual([]);
  // Not vacuous: it found the real version section, at a major step.
  expect(result.source).toBe("## [1.0.0] - 2026-12-11");
  expect(result.previous).toBe("0.15.1");
  expect(result.level).toBe("major");
  expect(result.breaking).toBe(false);
  expect(result.versionSectionsRead).toBe(2);
});

test("a breaking heading in the real Context notes refuses a patch bump (red)", async () => {
  const changelog = (await realChangelog()).replace(
    "## [Unreleased]\n",
    [
      "## [Unreleased]",
      "",
      "### Changed (breaking)",
      "",
      "- A change Context could not ship in a patch.",
      "",
    ].join("\n"),
  );
  const result = breakingBumpProblems(changelog, "1.0.1", {
    name: "opum-ai/opum-context's CHANGELOG.md",
  });
  expect(result.source).toBe("## [Unreleased]");
  expect(result.previous).toBe("1.0.0");
  expect(result.level).toBe("patch");
  expect(result.breaking).toBe(true);
  expect(result.problems).toHaveLength(1);
  expect(result.problems[0]).toContain("patch bump");
});

test("the reader asks GitHub for opum-ai/opum-context at dev, then reads the file at the commit it resolved", async () => {
  const sha = "b".repeat(40);
  const calls: string[][] = [];
  const run = async (_command: string, args: readonly string[]) => {
    calls.push([...args]);
    if (args[1]?.includes("/commits/")) return { stdout: `${sha}\n` };
    return { stdout: "## [1.0.0] - 2026-12-11\n" };
  };
  const read = await readLoreChangelog({ execFile: run });
  expect(calls[0]).toEqual([
    "api",
    "repos/opum-ai/opum-context/commits/dev",
    "--jq",
    ".sha",
  ]);
  expect(calls[1]).toContain(
    `repos/opum-ai/opum-context/contents/CHANGELOG.md?ref=${sha}`,
  );
  expect(read.sha).toBe(sha);
  expect(read.text).toBe("## [1.0.0] - 2026-12-11\n");
  expect(read.ref).toBe("dev");
});

test("lore-check.yml installs the Context source with --ignore-scripts, and the stale npm-only claim is gone (OTSK-658, OTSK-656 AC3)", async () => {
  const workflow = await readFile(
    join(import.meta.dir, "..", ".github", "workflows", "lore-check.yml"),
    "utf8",
  );
  const lines = workflow.split("\n");

  // Positive controls: the file was read and both install paths are present. A
  // missing anchor fails here rather than passing on nothing.
  expect(workflow.length).toBeGreaterThan(1000);
  expect(workflow).toContain("npm install -g --ignore-scripts @opum-ai/lore@");

  // #73 Opus review N4: EVERY bun/npm install of EXTERNAL source carries
  // --ignore-scripts, not merely "one flagged line exists". The single
  // exemption is this repository's own root install, which runs only this
  // checkout's devDependencies; a second unflagged install of another
  // repository's tree must fail here.
  const installs = lines
    .map((line, index) => ({
      command: line.trim().replace(/^-\s*run:\s*/, ""),
      index,
    }))
    .filter(({ command }) =>
      /^(?:if )?(?:\(cd [^)]* && )?(?:bun|npm) install\b/.test(command),
    );
  const root = installs.filter(
    ({ command }) =>
      command === "bun install --frozen-lockfile --linker=isolated",
  );
  expect(root).toHaveLength(1);
  const external = installs.filter((entry) => !root.includes(entry));
  expect(external).toHaveLength(2); // the npm pin and the Context source build
  for (const { command, index } of external)
    expect(`${index + 1}: ${command}`).toContain("--ignore-scripts");

  // #73 Opus review N5: the source build's `dest` is the Context clone, and
  // the clone names opum-ai/opum-context.git — not another repository.
  const clone = lines.findIndex((line) => line.includes("git clone"));
  expect(clone).toBeGreaterThan(-1);
  expect(lines[clone]).toContain("https://github.com/opum-ai/opum-context.git");
  expect(lines.slice(Math.max(0, clone - 3), clone + 6).join("\n")).toContain(
    'dest="$RUNNER_TEMP/opum-context"',
  );

  // OTSK-656 AC3: the comment no longer claims the npm pin became the only
  // path once 0.13.0 published; it names the 1.0.0 source fallback as live.
  expect(workflow).not.toContain("again the only path");
  expect(workflow).toContain("the source fallback is the LIVE path");
});

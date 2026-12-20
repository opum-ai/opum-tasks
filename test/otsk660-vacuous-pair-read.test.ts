import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  breakingBumpProblems,
  checkPairBreakingBump,
} from "../scripts/check-breaking-bump.mjs";

/**
 * OTSK-660. The measured defect (2026-12-11): at opum-tasks dev 1cc4e7d the
 * pair gate read Context dev, whose `## [Unreleased]` was EMPTY because the
 * `## [1.0.0]` section existed only on the #77 branch, and it passed for
 * 1.0.0. A gate whose clean answer authorises a release must refuse when it
 * read nothing and name what it looked for (the fleet rule, OPAG-268).
 *
 * The cases use the REAL Context text captured at
 * opum-ai/opum-context@5da7d35b (opum-ai/opum-context#77 head): the 1.0.0
 * section is present in the fixture and removed for the red case.
 */

const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "otsk654",
  "context-changelog-1.0.0-section.md",
);

// The headings after the captured section give the parser its `previous`.
const TAIL = [
  "## History: lore (0.15.1 and earlier)",
  "",
  "## [0.15.1] - 2026-11-21",
  "",
  "- Released.",
  "",
].join("\n");

const SHA = "d".repeat(40);

async function texts() {
  const captured = await readFile(FIXTURE, "utf8");
  const unreleasedOnly = captured.slice(0, captured.indexOf("## [1.0.0]"));
  return {
    real: `${captured}\n${TAIL}`,
    emptyUnreleased: `${unreleasedOnly}${TAIL}`,
  };
}

const EMPTY_MESSAGE = [
  'has no "## 1.0.0" section and its "## [Unreleased]" section is empty',
  "nothing was read for 1.0.0",
];

test("the real Context 1.0.0 section still passes (green, positive control)", async () => {
  const { real } = await texts();
  expect(real).toContain("## [1.0.0] - 2026-12-11");
  const result = breakingBumpProblems(real, "1.0.0", {
    name: "opum-ai/opum-context's CHANGELOG.md",
  });
  expect(result.problems).toEqual([]);
  expect(result.source).toBe("## [1.0.0] - 2026-12-11");
});

test("a version with no section and an empty Unreleased refuses, naming what it looked for (red)", async () => {
  const { emptyUnreleased } = await texts();
  const result = breakingBumpProblems(emptyUnreleased, "1.0.0", {
    name: "opum-ai/opum-context's CHANGELOG.md",
  });
  expect(result.source).toBe("## [Unreleased]");
  expect(result.previous).toBe("0.15.1");
  expect(result.problems).toHaveLength(1);
  for (const fragment of EMPTY_MESSAGE)
    expect(result.problems[0]).toContain(fragment);
});

test("a non-empty Unreleased section is notes and passes", async () => {
  const { emptyUnreleased } = await texts();
  const withNote = emptyUnreleased.replace(
    "## [Unreleased]\n",
    "## [Unreleased]\n\n### Fixed\n\n- A real note for the next version.\n",
  );
  const result = breakingBumpProblems(withNote, "1.0.1", {
    name: "opum-ai/opum-context's CHANGELOG.md",
  });
  expect(result.problems).toEqual([]);
  expect(result.source).toBe("## [Unreleased]");
});

test("an Unreleased section holding only headings is still empty", async () => {
  const { emptyUnreleased } = await texts();
  const headingsOnly = emptyUnreleased.replace(
    "## [Unreleased]\n",
    "## [Unreleased]\n\n### Changed\n\n### Fixed\n",
  );
  const result = breakingBumpProblems(headingsOnly, "1.0.0", {
    name: "opum-ai/opum-context's CHANGELOG.md",
  });
  expect(result.problems[0]).toContain("nothing was read for 1.0.0");
});

test("the pair gate refuses through its public entry point, naming the peer ref", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "otsk660-")));
  try {
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    await writeFile(
      join(directory, "CHANGELOG.md"),
      ["# Changelog", "", "## 1.0.0", "", "- A note.", ""].join("\n"),
    );
    const { emptyUnreleased } = await texts();
    const result = await checkPairBreakingBump({
      directory,
      read: async ({ ref }) => ({ text: emptyUnreleased, ref, sha: SHA }),
    });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toStartWith("lore (");
    expect(result.problems[0]).toContain(`opum-ai/opum-context@dev (${SHA})`);
    expect(result.problems[0]).toContain("nothing was read for 1.0.0");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

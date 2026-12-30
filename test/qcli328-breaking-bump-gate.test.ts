import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  breakingBumpProblems,
  bumpLevel,
} from "../scripts/check-breaking-bump.mjs";

/**
 * QCLI-328 (opum-doc
 * docs/adr/gate-release-prep-on-a-breaking-changelog-entry-at-a-patch-bump.md).
 * 0.6.2's entry correctly called its envelope change breaking, and it
 * shipped as a patch. The gate checks the CHANGELOG against the chosen
 * number. It is proven both ways on ONE tree: the same CHANGELOG is rejected
 * at a patch bump and accepted at a minor bump.
 */

const SCRIPT = new URL("../scripts/check-breaking-bump.mjs", import.meta.url)
  .pathname;
const COMMENTS = new URL("../scripts/changelog-comments.mjs", import.meta.url)
  .pathname;

const BREAKING_UNRELEASED = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "### Changed (breaking)",
  "",
  "- An envelope moved.",
  "",
  "## 1.4.0 - 2026-09-01",
  "",
  "### Fixed",
  "",
  "- Something.",
].join("\n");

test("bump levels", () => {
  expect(bumpLevel("1.4.0", "1.4.1")).toBe("patch");
  expect(bumpLevel("1.4.0", "1.5.0")).toBe("minor");
  expect(bumpLevel("0.10.0", "0.11.0")).toBe("minor");
  expect(bumpLevel("1.4.0", "2.0.0")).toBe("major");
});

test("bump PR, notes still under Unreleased: patch is refused, minor and major pass (one tree)", () => {
  const patch = breakingBumpProblems(BREAKING_UNRELEASED, "1.4.1");
  expect(patch).toMatchObject({
    source: "## Unreleased",
    previous: "1.4.0",
    level: "patch",
    breaking: true,
  });
  expect(patch.problems).toHaveLength(1);
  expect(patch.problems[0]).toContain("1.4.0 -> 1.4.1 is a patch bump");
  for (const version of ["1.5.0", "2.0.0"])
    expect(breakingBumpProblems(BREAKING_UNRELEASED, version).problems).toEqual(
      [],
    );
});

test("after the changelog is finalized: the version's own section is read against the heading below it", () => {
  const finalized = BREAKING_UNRELEASED.replace(
    "## Unreleased",
    "## Unreleased\n\n## 1.4.1 - 2026-09-02",
  );
  const patch = breakingBumpProblems(finalized, "1.4.1");
  expect(patch).toMatchObject({
    source: "## 1.4.1 - 2026-09-02",
    previous: "1.4.0",
    breaking: true,
  });
  expect(patch.problems).toHaveLength(1);
  const minor = finalized.replace("## 1.4.1 -", "## 1.5.0 -");
  expect(breakingBumpProblems(minor, "1.5.0").problems).toEqual([]);
});

test("no breaking heading: a patch bump passes", () => {
  const plain = BREAKING_UNRELEASED.replace(
    "### Changed (breaking)",
    "### Fixed",
  );
  const result = breakingBumpProblems(plain, "1.4.1");
  expect(result).toMatchObject({ breaking: false, level: "patch" });
  expect(result.problems).toEqual([]);
});

test("a breaking heading in an OLDER section does not bind the current bump", () => {
  // Between releases, package.json names the last release and its own section
  // is what gets checked. An earlier breaking section is history.
  const history = [
    "## Unreleased",
    "",
    "## 1.5.1 - 2026-09-03",
    "",
    "### Fixed",
    "",
    "- A patch fix.",
    "",
    "## 1.5.0 - 2026-09-02",
    "",
    "### Changed (breaking)",
    "",
    "- A breaking change.",
    "",
    "## 1.4.0 - 2026-09-01",
    "",
    "### Fixed",
    "",
    "- Earlier.",
  ].join("\n");
  expect(breakingBumpProblems(history, "1.5.1").problems).toEqual([]);
});

test("an empty own-version section refuses, naming the empty section; a non-empty one passes (OTSK-686 N2)", () => {
  const empty = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "- Pending.",
    "",
    "## 1.4.1 - 2026-09-02",
    "",
    "### Fixed",
    "",
    "## 1.4.0 - 2026-09-01",
    "",
    "### Fixed",
    "",
    "- Earlier.",
  ].join("\n");
  const red = breakingBumpProblems(empty, "1.4.1");
  expect(red.source).toBe("## 1.4.1 - 2026-09-02");
  expect(red.problems).toHaveLength(1);
  expect(red.problems[0]).toContain(
    'has an empty "## 1.4.1 - 2026-09-02" section',
  );
  expect(red.problems[0]).toContain("nothing was read for 1.4.1");

  const green = breakingBumpProblems(
    empty.replace(
      "## 1.4.1 - 2026-09-02\n\n### Fixed\n",
      "## 1.4.1 - 2026-09-02\n\n### Fixed\n\n- A real fix.\n",
    ),
    "1.4.1",
  );
  expect(green.problems).toEqual([]);
});

test("notes-free Unreleased text is refused; a real bullet note passes (OTSK-686 N3)", () => {
  const base = [
    "# Changelog",
    "",
    "## Unreleased",
    "__BODY__",
    "## 1.4.0 - 2026-09-01",
    "",
    "### Fixed",
    "",
    "- Earlier.",
  ].join("\n");
  for (const body of [
    "<!-- notes go here -->",
    "<!--\nnotes go here\non several lines\n-->",
    "_Nothing yet._",
    "-",
    "*",
    "+",
  ]) {
    const result = breakingBumpProblems(
      base.replace("__BODY__", `\n${body}\n`),
      "1.4.1",
    );
    expect(result.source).toBe("## Unreleased");
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("is empty");
    expect(result.problems[0]).toContain("nothing was read for 1.4.1");
  }
  const green = breakingBumpProblems(
    base.replace("__BODY__", "\n- A real note.\n"),
    "1.4.1",
  );
  expect(green.problems).toEqual([]);
});

test("Windows line ends: a CRLF changelog is read like an LF one, dated heading and all (O6)", () => {
  const finalized = BREAKING_UNRELEASED.replace(
    "## Unreleased",
    "## Unreleased\n\n## 1.4.1 - 2026-09-02",
  );
  const lf = breakingBumpProblems(finalized, "1.4.1");
  expect(lf).toMatchObject({
    source: "## 1.4.1 - 2026-09-02",
    previous: "1.4.0",
    breaking: true,
  });
  expect(lf.problems).toHaveLength(1);
  const crlf = breakingBumpProblems(finalized.replace(/\n/g, "\r\n"), "1.4.1");
  expect(crlf).toMatchObject({
    source: "## 1.4.1 - 2026-09-02",
    previous: "1.4.0",
    breaking: true,
  });
  expect(crlf.problems).toEqual(lf.problems);
});

const repo = join(import.meta.dir, "..");
const bumpSource = await readFile(
  join(repo, "scripts", "check-breaking-bump.mjs"),
  "utf8",
);

async function importBumpMutant(mutatedSource: string, name: string) {
  const file = join(
    repo,
    "scripts",
    `.qcli328-mutant-${process.pid}-${name}.mjs`,
  );
  await writeFile(file, mutatedSource);
  try {
    return (await import(pathToFileURL(file).href)) as {
      breakingBumpProblems: typeof breakingBumpProblems;
    };
  } finally {
    await rm(file, { force: true });
  }
}

test("mutant: without the LF normalisation the CRLF changelog is misread (no version recognised)", async () => {
  const needle = 'const text = changelog.replace(/\\r\\n/g, "\\n");';
  expect(bumpSource.split(needle).length - 1).toBe(1);
  const mutatedSource = bumpSource.replace(needle, "const text = changelog;");
  expect(mutatedSource).not.toBe(bumpSource);
  const mutant = await importBumpMutant(mutatedSource, "crlf");
  const finalized = BREAKING_UNRELEASED.replace(
    "## Unreleased",
    "## Unreleased\n\n## 1.4.1 - 2026-09-02",
  ).replace(/\n/g, "\r\n");
  const original = breakingBumpProblems(finalized, "1.4.1");
  expect(original).toMatchObject({
    source: "## 1.4.1 - 2026-09-02",
    previous: "1.4.0",
  });
  const mutantVerdict = mutant.breakingBumpProblems(finalized, "1.4.1");
  expect(mutantVerdict.source).not.toBe("## 1.4.1 - 2026-09-02");
  expect(mutantVerdict.previous).toBeNull();
});

test("the real CHANGELOG: the current version passes, and 0.6.2 -- the motivating case -- is caught", async () => {
  const real = await readFile(
    new URL("../CHANGELOG.md", import.meta.url),
    "utf8",
  );
  const version = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ).version;
  const current = breakingBumpProblems(real, version);
  expect(current.sectionsRead).toBeGreaterThan(5);
  expect(current.problems).toEqual([]);
  // Positive control on real history: the gate would have refused 0.6.2.
  // The 0.6.2 entry itself is not rewritten (ADR).
  const incident = breakingBumpProblems(real, "0.6.2");
  expect(incident).toMatchObject({
    previous: "0.6.1",
    level: "patch",
    breaking: true,
  });
  expect(incident.problems).toHaveLength(1);
});

test("the CLI exits 1 on a patch bump over a breaking section and 0 on a minor one, same files", async () => {
  // realpath: on macOS tmpdir() is under /var, a symlink to /private/var, and
  // the script only runs its CLI when argv[1] resolves to its own URL.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "qcli328-")));
  try {
    await writeFile(join(dir, "CHANGELOG.md"), BREAKING_UNRELEASED);
    const run = async (version: string) => {
      await writeFile(join(dir, "package.json"), JSON.stringify({ version }));
      // The script reads the checkout it lives in; copy it next to the
      // files, with the one local module it imports (changelog-comments.mjs,
      // which is dependency-free by design).
      const copy = join(dir, "check.mjs");
      await writeFile(
        copy,
        (await readFile(SCRIPT, "utf8")).replace(
          'new URL("..", import.meta.url)',
          'new URL(".", import.meta.url)',
        ),
      );
      await writeFile(
        join(dir, "changelog-comments.mjs"),
        await readFile(COMMENTS),
      );
      const child = Bun.spawnSync(["node", copy], {
        stdout: "pipe",
        stderr: "pipe",
      });
      return { exitCode: child.exitCode, stderr: child.stderr.toString() };
    };
    const patch = await run("1.4.1");
    expect(patch.exitCode).toBe(1);
    expect(patch.stderr).toContain("patch bump");
    expect((await run("1.5.0")).exitCode).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

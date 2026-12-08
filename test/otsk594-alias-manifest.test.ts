import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { validateAliasManifest } from "../scripts/quest-alias-package.mjs";

/**
 * OTSK-594 / DEC-317 (a1) clause 1: one rule for "the alias is at the module's
 * version", used on the source tree, the staged tarball and the final tarball.
 * Each row names the clause it exercises, in both directions.
 */

const good = (version: string) => ({
  name: "@opum-ai/quest",
  version,
  bin: { quest: "./bin/quest.cjs" },
  dependencies: { "@opum-ai/tasks": version },
});

test("a well-formed alias passes at any version it declares", () => {
  for (const version of ["9.9.9", "9.9.9-rc.1", "1.0.0"])
    expect(validateAliasManifest(good(version), version)).toEqual([]);
});

test("the checked-in alias is well formed at the module version", () => {
  const root = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
  );
  const alias = JSON.parse(
    readFileSync(
      join(import.meta.dir, "..", "npm", "quest-alias", "package.json"),
      "utf8",
    ),
  );
  expect(validateAliasManifest(alias, root.version)).toEqual([]);
});

test("each way an alias can fail to match the module is refused, naming the clause", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["name", { ...good("9.9.9"), name: "@opum-ai/other" }, "is named"],
    ["version", good("9.9.8"), "declares version"],
    [
      "caret pin",
      { ...good("9.9.9"), dependencies: { "@opum-ai/tasks": "^9.9.9" } },
      "expected exactly 9.9.9",
    ],
    [
      "other module version",
      { ...good("9.9.9"), dependencies: { "@opum-ai/tasks": "9.9.8" } },
      "expected exactly 9.9.9",
    ],
    [
      "second dependency",
      {
        ...good("9.9.9"),
        dependencies: { "@opum-ai/tasks": "9.9.9", left: "1.0.0" },
      },
      "and nothing else",
    ],
    [
      "no dependency",
      { ...good("9.9.9"), dependencies: undefined },
      "and nothing else",
    ],
    [
      "optionalDependencies",
      { ...good("9.9.9"), optionalDependencies: { x: "1.0.0" } },
      "must not declare optionalDependencies",
    ],
    ["bin", { ...good("9.9.9"), bin: { tasks: "./x.cjs" } }, "bin must be"],
  ];
  for (const [label, manifest, expected] of cases) {
    const problems = validateAliasManifest(manifest, "9.9.9");
    expect(problems.length, label).toBeGreaterThan(0);
    expect(problems.join("\n"), label).toContain(expected);
  }
  expect(validateAliasManifest(null, "9.9.9")).toEqual([
    "the alias package.json is not an object",
  ]);
});

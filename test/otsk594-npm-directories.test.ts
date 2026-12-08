import { expect, test } from "bun:test";

import { platformPackageDirectories } from "../scripts/npm-package-directories.mjs";

const platforms = [
  "tasks-darwin-arm64",
  "tasks-darwin-x64",
  "tasks-linux-arm64",
  "tasks-linux-x64",
  "tasks-win32-arm64",
  "tasks-win32-x64",
];

// OTSK-594: both directions. The alias directory is accepted and is not a
// platform package; any other entry is refused by name.
test("npm/ accepts the six platform packages plus quest-alias", () => {
  expect(platformPackageDirectories([...platforms, "quest-alias"])).toEqual(
    platforms,
  );
  expect(platformPackageDirectories(platforms)).toEqual(platforms);
});

test("npm/ refuses a stray entry and names it", () => {
  for (const stray of ["quest-foo", "quest-alias-2", "tasks", "notes.txt"]) {
    expect(() =>
      platformPackageDirectories([...platforms, "quest-alias", stray]),
    ).toThrow(stray);
  }
});

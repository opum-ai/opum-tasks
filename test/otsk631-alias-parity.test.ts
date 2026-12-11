import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { load } from "js-yaml";

import {
  ALIAS_PATH,
  checkAliasParity,
  PACKAGE_PATH,
  requireAliasParity,
} from "../scripts/qualification/alias-parity.mjs";
import { credentialJobProblems } from "../scripts/qualification/credential-job-guard.mjs";

/**
 * OTSK-631, constitution Article 3 clause 8, read at opum-doc main
 * 6b5b8884 (opum-ai/opum-doc#2347): while the alias window lasts the
 * @opum-ai/quest alias carries X and depends on @opum-ai/tasks at exactly X,
 * and clause 6's release refusal covers it.
 *
 * DEC-317 (a1) item 1 fixes what "X" is at gate time: the committed manifest
 * carries X, and the X-rc.N spelling exists only in the packed tarball, so a
 * strict equality must NOT refuse the rc release.
 */

const repo = join(import.meta.dir, "..");

const alias = (version: string, dependency: unknown = version) => ({
  name: "@opum-ai/quest",
  version,
  bin: { quest: "./bin/quest.cjs" },
  dependencies: { "@opum-ai/tasks": dependency },
  publishConfig: { access: "public" },
});

test("green: a well-formed alias passes at the version it declares", () => {
  for (const version of ["0.15.1", "1.0.0"]) {
    const verdict = checkAliasParity({ version, manifest: alias(version) });
    expect(verdict.ok, String(verdict.problem)).toBe(true);
    if (verdict.ok)
      expect(verdict.message).toContain(`@opum-ai/quest@${version}`);
  }
});

test("red: an alias version that is not X is refused, naming both", () => {
  const verdict = checkAliasParity({
    version: "1.0.0",
    manifest: alias("1.0.1"),
  });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain('declares version "1.0.1", expected 1.0.0');
  expect(verdict.problem).toContain("Article 3.8");
});

test("red: a range, a tag and an rc prefix are all not exactly X", () => {
  for (const dependency of [
    "^1.0.0",
    "~1.0.0",
    ">=1.0.0",
    "latest",
    "1.0.0-rc.1",
    "1.0.0 || 2.0.0",
  ]) {
    const verdict = checkAliasParity({
      version: "1.0.0",
      manifest: alias("1.0.0", dependency),
    });
    expect(verdict.ok, dependency).toBe(false);
    expect(verdict.problem, dependency).toContain("expected exactly 1.0.0");
  }
});

test("red: a second dependency is refused", () => {
  const manifest = {
    ...alias("1.0.0"),
    dependencies: { "@opum-ai/tasks": "1.0.0", left: "1.0.0" },
  };
  const verdict = checkAliasParity({ version: "1.0.0", manifest });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("@opum-ai/tasks");
});

test("red: a missing or malformed X refuses rather than passing", () => {
  for (const version of ["", undefined, null, 1]) {
    const verdict = checkAliasParity({
      version: version as unknown as string,
      manifest: alias("1.0.0"),
    });
    expect(verdict.ok, String(version)).toBe(false);
    expect(verdict.problem).toContain("refuses rather than assumes");
    // OTSK-649(c): the missing X comes from the ROOT manifest, so the refusal
    // must name that file. It used to cite the alias manifest instead, sending
    // a reader to the file the version was being checked against.
    expect(verdict.problem, String(version)).toContain(PACKAGE_PATH);
    expect(verdict.problem, String(version)).toContain("source of X");
    expect(verdict.problem, String(version)).not.toContain(ALIAS_PATH);
  }
});

test("red: an unreadable manifest refuses rather than passing", async () => {
  const verdict = await requireAliasParity({
    version: "1.0.0",
    read: async () => {
      throw new Error("ENOENT: no such file or directory");
    },
  });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("could not be read");
  expect(verdict.problem).toContain("Article 3.8");
});

test("red: a manifest that is not an object is refused", () => {
  for (const manifest of [null, [], "alias", 7]) {
    const verdict = checkAliasParity({
      version: "1.0.0",
      manifest: manifest as unknown,
    });
    expect(verdict.ok, JSON.stringify(manifest)).toBe(false);
  }
});

test("green: this checkout's real manifests are the alias for its own version", async () => {
  // Unconditional, so drift fails here on dev in CI rather than first at a tag.
  const { version } = JSON.parse(
    await readFile(join(repo, "package.json"), "utf8"),
  );
  const manifest = JSON.parse(await readFile(join(repo, ALIAS_PATH), "utf8"));
  const direct = checkAliasParity({ version, manifest, source: ALIAS_PATH });
  expect(direct.ok, String(direct.problem)).toBe(true);
  // Through the real reader as well, so the default path is exercised.
  const read = await requireAliasParity({ version });
  expect(read.ok, String(read.problem)).toBe(true);
});

test("green: the CLI exits 0 on this checkout", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      join(repo, "scripts", "qualification", "alias-parity.mjs"),
      "--require",
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  expect(result.exitCode, String(result.stderr)).toBe(0);
  expect(String(result.stdout)).toContain("Article 3.8");
});

test("release.yml runs the alias gate, in the secret-free gate job, before npm", () => {
  const text = readFileSync(
    join(repo, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const doc = load(text) as {
    jobs: Record<string, { steps?: Array<Record<string, unknown>> }>;
  };
  const steps = doc.jobs.gate?.steps ?? [];
  const names = steps
    .map(
      (step, position) =>
        `${position}:${String(step.name ?? step.uses ?? "?")}`,
    )
    .join(" | ");
  const index = steps.findIndex((step) =>
    String(step.run ?? "").includes(
      "scripts/qualification/alias-parity.mjs --require",
    ),
  );
  expect(index, "the gate job does not run alias-parity").toBeGreaterThan(-1);
  expect(steps[index].env).toBeUndefined();
  expect(steps[index].uses).toBeUndefined();

  // OTSK-649(b): the pair is checked first, so the alias gate IMMEDIATELY
  // follows the lore/quest peer parity gate. The assertion that stood here was
  // `npm === -1 || index < npm`, and the gate job has no npm step, so npm was
  // always -1 and the disjunct always true: it tested nothing. This pins the
  // adjacency the plan asked for, and names both gates in the failure.
  const peer = steps.findIndex((step) =>
    String(step.run ?? "").includes("version-parity.mjs --require"),
  );
  expect(
    peer,
    `the gate job does not run the peer parity gate; steps: ${names}`,
  ).toBeGreaterThan(-1);
  expect(
    index,
    `the alias gate does not follow the peer parity gate; steps: ${names}`,
  ).toBe(peer + 1);

  // Still before the pair's bump-level gate, which reads both CHANGELOGs over
  // the network and must not run ahead of the local checks it depends on.
  const bump = steps.findIndex((step) =>
    String(step.run ?? "").includes("check-breaking-bump.mjs --pair"),
  );
  expect(
    bump,
    `the gate job does not run the pair bump gate; steps: ${names}`,
  ).toBeGreaterThan(-1);
  expect(
    index,
    `the alias gate moved after the pair bump gate; steps: ${names}`,
  ).toBeLessThan(bump);

  // Non-vacuous npm comparison: the gate job holds no npm step, so compare
  // against the WORKFLOW's real npm calls, flattened in document order. The
  // positive control is the count assertion: with no npm call anywhere the
  // empty-before list below would pass for the wrong reason.
  const ordered = Object.entries(doc.jobs).flatMap(([job, definition]) =>
    (definition.steps ?? []).map((step, position) => ({
      job,
      position,
      run: String(step.run ?? ""),
    })),
  );
  const gateStart = ordered.findIndex((entry) => entry.job === "gate");
  expect(gateStart, "release.yml has no gate job").toBeGreaterThan(-1);
  const npmCalls = ordered
    .map((entry, offset) => ({ ...entry, offset }))
    .filter((entry) => /\bnpm\b/.test(entry.run));
  expect(
    npmCalls.length,
    "release.yml runs no npm command; the comparison below would be vacuous",
  ).toBeGreaterThan(0);
  const before = npmCalls
    .filter((entry) => entry.offset < gateStart + index)
    .map((entry) => `${entry.job}:${entry.position}`);
  expect(before, "an npm call runs before the alias gate").toEqual([]);

  // Adding a step to a secret-free job leaves the credential job untouched.
  expect(credentialJobProblems(text)).toEqual([]);
});

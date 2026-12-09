import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  rollbackLines,
  recordDistTags,
} from "../scripts/qualification/dist-tag-record.mjs";
import { requestedLauncherProblems } from "../scripts/qualification/pair-receipt.mjs";
import { requireLatest } from "../scripts/qualification/require-latest.mjs";
import { RELEASE_PACKAGES } from "../scripts/promote-release.mjs";

/**
 * DEC-331 item 4 (OTSK-614): promotion moves `latest` from CI, in three
 * approval windows with a credential-free gate in front of the two that hold
 * the npm-release environment. These pin the workflow shape, the secret
 * surface of each job and the new scripts; they never touch a registry.
 */

const repo = join(import.meta.dir, "..");
const promotePath = join(repo, ".github", "workflows", "release-promote.yml");

const job = (workflow: string, name: string): string => {
  const start = workflow.indexOf(`\n  ${name}:`);
  if (start === -1) throw new Error(`no job named ${name}`);
  const rest = workflow.slice(start + 1);
  const afterHeaderLine = rest.indexOf("\n") + 1;
  const match = /^ {2}[a-z][a-z-]*:$/m.exec(rest.slice(afterHeaderLine));
  return match ? rest.slice(0, afterHeaderLine + match.index) : rest;
};

/**
 * Every line inside a `run:` block, as `file:line: text`. A line-based read,
 * because the property under test is what a shell executes: an expression in
 * `env:` or `if:` is data the runner resolves, while one inside `run:` is
 * substituted into a script.
 */
const runBlockLines = (workflow: string): string[] => {
  const lines = workflow.split("\n");
  const found: string[] = [];
  let blockIndent = -1;
  lines.forEach((line) => {
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== -1) {
      if (line.trim() === "" || indent > blockIndent) {
        found.push(line);
        return;
      }
      blockIndent = -1;
    }
    const match = /^ {0,}(- )?run: ?(.*)$/.exec(line);
    if (!match) return;
    const value = match[2].trim();
    if (value === "" || value.startsWith("|") || value.startsWith(">")) {
      blockIndent = indent;
      return;
    }
    found.push(value);
  });
  return found;
};

const EXPRESSION = /\$\{\{\s*(inputs|github)\./;

test("the workflow has exactly the gate, promote, alias and finalize jobs", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const headers = [...workflow.matchAll(/^ {2}([a-z][a-z-]*):$/gm)].map(
    (match) => match[1],
  );
  expect(headers).toEqual(["gate", "promote", "alias", "finalize"]);
});

test("the gate job is credential-free and reads only the pair receipt", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const gate = job(workflow, "gate");
  expect(gate).toContain("if: inputs.phase != 'finalize'");
  expect(gate).not.toContain("environment:");
  expect(gate).not.toContain("id-token");
  expect(gate).not.toContain("NPM_STAGE_TOKEN");
  // DEC-331 (a3): the read token is named directly, with no GITHUB_TOKEN
  // fallback -- a fallback would turn a missing secret into a misleading
  // "receipt unreadable", because the job's own token cannot read another
  // private repository.
  expect(gate).toContain("GH_TOKEN: ${{ secrets.E2E_RECEIPT_READ_TOKEN }}");
  expect(gate).not.toContain("|| secrets.GITHUB_TOKEN");
  // Missing means refused BY NAME, before the receipt read is attempted.
  expect(gate).toContain("E2E_RECEIPT_READ_TOKEN is not set");
  expect(gate).toContain("DEC-331 (a3)");
  const refusalAt = gate.indexOf("E2E_RECEIPT_READ_TOKEN is not set");
  const readAt = gate.indexOf("pair-receipt.mjs --require");
  expect(refusalAt).toBeLessThan(readAt);
  // The rc the promotion names is checked against the receipt's, not defaulted.
  expect(gate).toContain(
    'node scripts/qualification/pair-receipt.mjs --require \\\n            --version "$VERSION" --launcher-rc "$LAUNCHER_RC"',
  );
  // The proven sha and the version every later job checks out and names.
  expect(gate).toContain("sha: ${{ steps.staging.outputs.sha }}");
  expect(gate).toContain("version: ${{ steps.version.outputs.version }}");
});

test("the E2E receipt token is read by the gate job and by no other", async () => {
  const workflow = await readFile(promotePath, "utf8");
  for (const name of ["promote", "alias", "finalize"]) {
    expect(job(workflow, name)).not.toContain("secrets.E2E_RECEIPT_READ_TOKEN");
  }
  const occurrences =
    workflow.split("secrets.E2E_RECEIPT_READ_TOKEN").length - 1;
  expect(occurrences).toBe(1);
});

test("promote holds the environment, checks out the proven sha and records before it moves", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const promote = job(workflow, "promote");
  expect(promote).toContain("if: inputs.phase == 'promote'");
  expect(promote).toContain("needs: gate");
  expect(promote).toContain("environment: npm-release");
  expect(promote).toContain("id-token: write");
  expect(promote).toContain("NPM_STAGE_TOKEN");
  expect(promote).toContain("ref: ${{ needs.gate.outputs.sha }}");
  expect(promote).toContain("--name release-candidate-bundle");
  // Q2: the record is written before the first tag moves, and nothing moves a
  // tag back on its own failure.
  const recordAt = promote.indexOf("dist-tag-record.mjs");
  const firstMove = promote.indexOf("npm dist-tag add");
  expect(recordAt).toBeGreaterThan(-1);
  expect(firstMove).toBeGreaterThan(-1);
  expect(recordAt).toBeLessThan(firstMove);
  expect(promote).not.toContain("--rollback");
  // The six platforms move by dist-tag; the launcher is staged at latest.
  expect(promote).toContain(
    "for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-arm64 win32-x64; do",
  );
  expect(promote).toContain(
    'npm stage publish "candidate/final/opum-ai-tasks-${VERSION}.tgz"',
  );
});

test("alias waits for a consumer-side read before it stages, and stages at latest", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const alias = job(workflow, "alias");
  expect(alias).toContain("if: inputs.phase == 'alias'");
  expect(alias).toContain("needs: gate");
  expect(alias).toContain("environment: npm-release");
  expect(alias).toContain("ref: ${{ needs.gate.outputs.sha }}");
  const read = alias.indexOf(
    'node scripts/qualification/require-platform-visibility.mjs "${VERSION}" --module',
  );
  const stage = alias.indexOf(
    'npm stage publish "candidate/final/opum-ai-quest-${VERSION}.tgz"',
  );
  expect(read).toBeGreaterThan(-1);
  expect(stage).toBeGreaterThan(-1);
  expect(read).toBeLessThan(stage);
});

test("finalize cuts the release with contents: write and nothing that can publish", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const finalize = job(workflow, "finalize");
  expect(finalize).toContain("if: inputs.phase == 'finalize'");
  // Its own proof, because a skipped `needs` would skip the release too.
  expect(finalize).not.toContain("needs:");
  expect(finalize).toContain("contents: write");
  expect(finalize).not.toContain("environment:");
  expect(finalize).not.toContain("id-token");
  expect(finalize).not.toContain("NPM_STAGE_TOKEN");
  expect(finalize).toContain("Prove which run this finalizes");
  expect(finalize).toContain("Refuse any ref but the release tag");
  expect(finalize).toContain("require-latest.mjs");
  expect(finalize).toContain("bundle-integrity.mjs --bundle candidate");
  expect(finalize).not.toContain("--without-alias");
  expect(finalize).toContain("require-attestations.mjs");
  // The X tarballs on latest must be the bundle's final/ files, not only the
  // staged rc that bundle-integrity reads.
  expect(finalize).toContain("verifyFinalLauncher");
  expect(finalize).toContain('candidate", "final"');
  expect(finalize).toContain(
    'github-release.mjs --version "$VERSION" --create',
  );
  // It publishes nothing, so it needs no registry-url in an npmrc.
  expect(finalize).not.toMatch(/^\s+registry-url:/m);
});

test("every publish line carries provenance, public access, no scripts and latest", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const publishes = runBlockLines(workflow).filter((line) =>
    line.trim().startsWith("npm stage publish"),
  );
  expect(publishes.length).toBe(2);
  for (const line of publishes) {
    expect(line).toContain("--provenance");
    expect(line).toContain("--access public");
    expect(line).toContain("--ignore-scripts");
    expect(line).toContain("--tag latest");
  }
});

test("no workflow input is interpolated into a run: block", async () => {
  const workflow = await readFile(promotePath, "utf8");
  const offenders = runBlockLines(workflow).filter((line) =>
    EXPRESSION.test(line),
  );
  expect(offenders).toEqual([]);
  // Positive control: the scanner sees an expression when one is present, so
  // the empty result above is a reading rather than a blind spot.
  const control = [
    "      - name: control",
    "        run: |",
    '          echo "${{ inputs.phase }}"',
  ].join("\n");
  expect(
    runBlockLines(control).filter((line) => EXPRESSION.test(line)),
  ).toEqual(['          echo "${{ inputs.phase }}"']);
});

test("the pair receipt refuses a receipt that qualified another rc", () => {
  expect(requestedLauncherProblems("1.2.3-rc.4", "1.2.3-rc.4")).toEqual([]);
  expect(requestedLauncherProblems("1.2.3-rc.4", "1.2.3-rc.3")).toEqual([
    "the pair receipt qualified launcher 1.2.3-rc.4, this promotion names 1.2.3-rc.3",
  ]);
  expect(requestedLauncherProblems(null, "1.2.3-rc.3")).toHaveLength(1);
});

test("dist-tag-record writes only a record validateRecord accepts", async () => {
  const record = {
    schemaVersion: 1 as const,
    kind: "quest.promotion-record.v1" as const,
    version: "1.2.3",
    recordedAt: "2026-12-09T00:00:00.000Z",
    packages: RELEASE_PACKAGES.map((name) => ({ name, priorLatest: "1.2.2" })),
  };
  const written: { path?: string; data?: string } = {};
  const code = await recordDistTags({
    recordPath: "promotion-record.json",
    version: "1.2.3",
    launcherVersion: "1.2.3-rc.1",
    plan: async () => ({ ok: true, record }),
    write: async (path, data) => {
      written.path = path;
      written.data = data;
    },
    log: () => {},
    error: () => {},
  });
  expect(code).toBe(0);
  expect(written.path).toBe("promotion-record.json");
  const parsed = JSON.parse(written.data ?? "{}");
  expect(parsed.kind).toBe("quest.promotion-record.v1");
  expect(parsed.path).toBe("promotion-record.json");
  const lines = rollbackLines(parsed);
  expect(lines).toHaveLength(RELEASE_PACKAGES.length + 1);
  expect(lines[0]).toBe(
    `npm dist-tag add "${RELEASE_PACKAGES[0]}@1.2.2" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
  );
  expect(lines.at(-1)).toBe(
    "node scripts/promote-release.mjs --rollback promotion-record.json",
  );
});

test("dist-tag-record refuses when the plan refuses, and writes nothing", async () => {
  let wrote = false;
  const lines: string[] = [];
  const code = await recordDistTags({
    recordPath: "promotion-record.json",
    version: "1.2.3",
    launcherVersion: "1.2.3-rc.1",
    plan: async () => ({ ok: false, problems: ["stale release-candidate"] }),
    write: async () => {
      wrote = true;
    },
    log: () => {},
    error: (line) => lines.push(line),
  });
  expect(code).toBe(1);
  expect(wrote).toBe(false);
  expect(lines.join("\n")).toContain("stale release-candidate");
});

test("require-latest retries a lagging read and passes once all eight agree", async () => {
  const attempts: string[] = [];
  const verdict = await requireLatest({
    version: "1.2.3",
    packages: ["a", "b"],
    readTags: async (name) => {
      attempts.push(name);
      return {
        latest: name === "b" && attempts.length < 3 ? "1.2.2" : "1.2.3",
      };
    },
    sleepFn: async () => {},
    log: () => {},
    error: () => {},
  });
  expect(verdict.ok).toBe(true);
});

test("require-latest refuses a mismatch and an unreadable tag set, naming each", async () => {
  const lines: string[] = [];
  const verdict = await requireLatest({
    version: "1.2.3",
    packages: ["a", "b"],
    attempts: 2,
    delayMs: 0,
    readTags: async (name) => {
      if (name === "b") throw new Error("503 Service Unavailable");
      return { latest: "1.2.2" };
    },
    sleepFn: async () => {},
    log: () => {},
    error: (line) => lines.push(line),
  });
  expect(verdict.ok).toBe(false);
  const output = lines.join("\n");
  expect(output).toContain('a: latest reads "1.2.2", not 1.2.3');
  expect(output).toContain("b: dist-tags unreadable (503 Service Unavailable)");
});

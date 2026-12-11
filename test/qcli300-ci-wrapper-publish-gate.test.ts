import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  REQUIRED_PLATFORMS,
  parseArgs,
  platformPackageNames,
  requireModuleVisibility,
  requirePlatformVisibility,
} from "../scripts/qualification/require-platform-visibility.mjs";

/**
 * QCLI-300: CI must not publish the wrapper until a consumer-side read
 * confirms every platform package resolves.
 *
 * QCLI-299 fixed this in scripts/publish-release.mjs and left the CI path with
 * the identical defect -- a shell loop, then the wrapper on the next line. The
 * propagation loop that followed ran AFTER the wrapper was already published,
 * which makes it a confirmation rather than a gate.
 *
 * The acceptance criterion asks for the refusal to be DEMONSTRATED rather than
 * reasoned about from the YAML, so the failure path here runs against an
 * injected read and never touches the network.
 */

const workflowPath = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "release.yml",
);
const verifyPath = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "release-verify.yml",
);

test("the gate refuses, reports per-package state, and does not report success", async () => {
  const logged: string[] = [];
  const errored: string[] = [];

  const result = await requirePlatformVisibility({
    version: "9.9.9",
    // One package never becomes visible. The gate must fail on exactly that.
    wait: async (names: readonly string[]) => ({
      ok: false,
      timedOut: true,
      attempts: 3,
      missing: ["@opum-ai/tasks-win32-arm64"],
      settleMs: 0,
      lastSeen: Object.fromEntries(
        names.map((name) => [
          name,
          { state: "absent" as const, publishedAt: null, problem: null },
        ]),
      ),
    }),
    // "absent-or-staged", not "absent": from a consumer read the two are
    // genuinely indistinguishable, which is the distinction the report exists
    // to preserve rather than collapse.
    classify: async () => ({
      state: "absent-or-staged" as const,
      publishedAt: null,
      stageId: null,
      evidence: null,
    }),
    log: (line: string) => logged.push(line),
    error: (line: string) => errored.push(line),
  });

  expect(result.ok).toBe(false);

  const report = errored.join("\n");
  expect(report).toContain("THE WRAPPER WAS NOT PUBLISHED");
  // The actionable half: which package, and what the registry says about it.
  expect(report).toContain("@opum-ai/tasks-win32-arm64");
  expect(report).toContain("Do NOT run npm unpublish");
  // A failed gate must never read as a completed release.
  expect(logged.join("\n")).not.toContain("Publishing the wrapper is now safe");
});

test("the gate passes only when every platform package resolves", async () => {
  const logged: string[] = [];
  const result = await requirePlatformVisibility({
    version: "9.9.9",
    wait: async () => ({
      ok: true,
      timedOut: false,
      attempts: 1,
      missing: [],
      settleMs: 0,
      lastSeen: {},
    }),
    log: (line: string) => logged.push(line),
    error: () => {},
  });

  expect(result.ok).toBe(true);
  expect(logged.join("\n")).toContain("Publishing the wrapper is now safe");
});

test("the gate covers all six platforms, matching the publish loop", () => {
  expect(REQUIRED_PLATFORMS).toHaveLength(6);
  expect(platformPackageNames()).toContain("@opum-ai/tasks-win32-arm64");
});

test("release.yml performs no registry read after staging: every consumer read is post-approval", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  // DEC-331 (a1)(1): the staging run ends at the stage step. A read here
  // would inspect a version that is not live; all of them moved to
  // release-verify.yml.
  expect(workflow).not.toContain("require-platform-visibility.mjs");
  expect(workflow).not.toContain("npm view ");
  expect(workflow).not.toContain("--verify-published");
  expect(workflow).not.toContain("bundle-integrity.mjs");
  expect(workflow).not.toContain("release-provenance.mjs --post");
});

test("release-verify.yml carries the moved registry verification", async () => {
  const workflow = await readFile(verifyPath, "utf8");
  // It exists there, and must not assert the cause it cannot justify.
  expect(workflow).toContain("Verify the registry serves what was staged");
  expect(workflow).toContain("all seven staged packages visible");
  expect(workflow).toContain("propagation lag for those is ruled out");
});

/**
 * The bounded-wait flags exist so the refusal can be run end to end. That run
 * is NOT a test here on purpose: classifyVersion shells out to `npm stage
 * list` to separate staged from never-landed, so an end-to-end invocation
 * needs the network and a credential, and would be flaky in CI for reasons
 * having nothing to do with this gate. The measured run is recorded on
 * QCLI-300 instead:
 *
 *   node scripts/qualification/require-platform-visibility.mjs 9.9.9 \
 *     --max-wait-ms 1 --registry http://127.0.0.1:9
 *   -> exit 1, "THE WRAPPER WAS NOT PUBLISHED. 6 of 6 ..."
 *
 * What stays testable hermetically is the argument parsing that run depends
 * on, so a typo in a flag name cannot silently turn the bounded wait back
 * into the 15-minute default.
 */
test("parseArgs reads the bounded-wait flags and leaves the version positional", () => {
  const parsed = parseArgs([
    "9.9.9",
    "--max-wait-ms",
    "1",
    "--registry",
    "http://127.0.0.1:9",
  ]);
  expect(parsed.version).toBe("9.9.9");
  expect(parsed.options.maxWaitMs).toBe(1);
  expect(parsed.options.registry).toBe("http://127.0.0.1:9");
});

test("parseArgs leaves both flags unset when they are not passed, as release.yml does", () => {
  const parsed = parseArgs([]);
  expect(parsed.version).toBeUndefined();
  expect(parsed.options.maxWaitMs).toBeUndefined();
  expect(parsed.options.registry).toBeUndefined();
});

// OTSK-594 / DEC-317 (a1) clause 1: the same gate one level up. The alias pins
// the module exactly, so it is not published until the module RESOLVES.

const unresolved = {
  ok: false,
  timedOut: true,
  attempts: 3,
  missing: ["@opum-ai/tasks"],
  settleMs: 0,
  lastSeen: {},
};
const resolved = { ...unresolved, ok: true, timedOut: false, missing: [] };

test("the module gate refuses when the module does not resolve, and names what it protects", async () => {
  const errored: string[] = [];
  const asked: string[] = [];
  const result = await requireModuleVisibility({
    version: "9.9.9-rc.1",
    wait: async (names: readonly string[], version: string) => {
      asked.push(`${names.join(",")}@${version}`);
      return unresolved;
    },
    classify: async () => ({
      state: "absent-or-staged" as const,
      publishedAt: null,
      stageId: null,
      evidence: null,
    }),
    log: () => {},
    error: (line: string) => errored.push(line),
  });
  expect(result.ok).toBe(false);
  expect(asked).toEqual(["@opum-ai/tasks@9.9.9-rc.1"]);
  const text = errored.join("\n");
  expect(text).toContain("THE ALIAS WAS NOT PUBLISHED");
  expect(text).toContain("@opum-ai/quest is NOT on the registry");
});

test("the module gate passes when the module resolves", async () => {
  const logged: string[] = [];
  const result = await requireModuleVisibility({
    version: "9.9.9-rc.1",
    wait: async () => resolved,
    log: (line: string) => logged.push(line),
    error: () => {},
  });
  expect(result.ok).toBe(true);
  expect(logged.join("\n")).toContain("Publishing the alias is now safe");
});

test("parseArgs reads --module and keeps the staged version positional", () => {
  const parsed = parseArgs(["--module", "9.9.9-rc.1"]);
  expect(parsed.options.module).toBe(true);
  expect(parsed.version).toBe("9.9.9-rc.1");
  expect(parseArgs(["9.9.9"]).options.module).toBeUndefined();
});

test("--module with no staged version refuses rather than defaulting to package.json's", () => {
  const result = Bun.spawnSync(
    [
      "node",
      join(
        import.meta.dir,
        "..",
        "scripts",
        "qualification",
        "require-platform-visibility.mjs",
      ),
      "--module",
    ],
    { stderr: "pipe" },
  );
  expect(result.exitCode).toBe(2);
  expect(new TextDecoder().decode(result.stderr)).toContain(
    "--module requires the staged version",
  );
});

test("OTSK-594: release-verify gates the platforms, gates the module, then stages the alias", async () => {
  const workflow = await readFile(verifyPath, "utf8");
  const at = (needle: string) => {
    const index = workflow.indexOf(needle);
    expect(index, needle).toBeGreaterThan(-1);
    return index;
  };
  const platformGate = at("- name: Gate -- all six platform packages");
  const moduleGate = at("- name: Gate -- the module resolves");
  const prepareJob = at("\n  prepare:");
  const aliasJob = at("\n  stage-alias:");
  expect(platformGate).toBeLessThan(moduleGate);
  expect(moduleGate).toBeLessThan(prepareJob);
  expect(prepareJob).toBeLessThan(aliasJob);

  // The alias stage is a sibling job gated on the verify job -- through the
  // secret-free prepare and preflight jobs (OTSK-630 PR 2) -- so a failed
  // module read leaves the alias unstaged (DEC-331 (a1)(2)).
  expect(workflow).toContain("needs: verify");

  // The alias publishes byte for byte from the qualified bundle. prepare
  // refuses when its staged version differs from the launcher's and derives
  // the tarball name; the credential job stages exactly that tarball, by the
  // plan's name, with the flags.
  const prepareBlock = workflow.slice(prepareJob, aliasJob);
  expect(prepareBlock).toContain('[ "$alias" = "$launcher" ]');
  expect(prepareBlock).toContain("they stage together");
  expect(prepareBlock).toContain('tarball="opum-ai-quest-${alias}.tgz"');
  const aliasBlock = workflow.slice(aliasJob);
  expect(aliasBlock).toContain("--tag release-candidate");
  expect(aliasBlock).toContain('npmc stage publish "${alias_path}"');
});

import { expect, test } from "bun:test";
import type { KeychainState } from "../../../scripts/publish-release.mjs";
import {
  classifyKeychainFailure,
  describeKeychainState,
  describeUnresolvedPackages,
  describeVerifiedRelease,
  diagnoseStaged,
  findKeychainToken,
  isPublished,
  isValidGranularTokenShape,
  publishPlatformsThenWrapper,
  requireAliasStagedWithLauncher,
  resolveToken,
  tokenShape,
} from "../../../scripts/publish-release.mjs";
import { REGISTRY_PINS } from "../../../scripts/qualification/registry-visibility.mjs";

/**
 * QCLI-285. These attack the two things that made a sibling repo's own
 * release costly tonight: a malformed stored credential reading as a
 * permissions problem, and a partial-publish rerun erroring on work that
 * already landed.
 */

test("tokenShape reports length, prefix, and whitespace without ever echoing the value", () => {
  const shape = tokenShape("npm_abcdefghijklmnopqrstuvwxyz0123456789");
  expect(shape).toEqual({ length: 40, prefix: "npm_", hasWhitespace: false });
  expect(JSON.stringify(shape)).not.toContain("abcdefgh");
});

test("a correctly shaped granular token passes", () => {
  const shape = tokenShape("npm_abcdefghijklmnopqrstuvwxyz0123456789");
  expect(isValidGranularTokenShape(shape)).toBe(true);
});

test("a token with the wrong prefix, wrong length, or internal whitespace fails the shape check", () => {
  expect(isValidGranularTokenShape(tokenShape("shortvalue"))).toBe(false);
  expect(
    isValidGranularTokenShape(tokenShape("a".repeat(40))), // right length, wrong prefix
  ).toBe(false);
  expect(
    isValidGranularTokenShape(
      tokenShape("npm_abcde fghijklmnopqrstuvwxyz012345"), // right length/prefix, has a space
    ),
  ).toBe(false);
});

test("resolveToken prefers the Keychain over NPM_TOKEN when both are present", async () => {
  const result = await resolveToken({
    env: { NPM_TOKEN: "npm_envtoken00000000000000000000000000" },
    findKeychainPassword: async () => ({
      state: "found",
      token: "npm_keychaintoken0000000000000000000000",
    }),
  });
  expect(result).toEqual({
    token: "npm_keychaintoken0000000000000000000000",
    source: "Keychain (npm-opum-ai-publish)",
    keychain: { state: "found" },
  });
});

test("resolveToken falls back to NPM_TOKEN when the Keychain has nothing", async () => {
  const result = await resolveToken({
    env: { NPM_TOKEN: "npm_envtoken00000000000000000000000000" },
    findKeychainPassword: async () => ({ state: "absent" }),
  });
  expect(result).toEqual({
    token: "npm_envtoken00000000000000000000000000",
    source: "NPM_TOKEN",
    keychain: { state: "absent" },
  });
});

test("resolveToken returns no token, not an error, when neither mechanism has one", async () => {
  const result = await resolveToken({
    env: {},
    findKeychainPassword: async () => ({ state: "absent" }),
  });
  expect(result).toEqual({
    token: null,
    source: null,
    keychain: { state: "absent" },
  });
});

/**
 * QCLI-349. The 0.9.0 publish read a present, valid token as absent: the
 * per-item ACL made `security` exit 36 in a non-interactive shell, and every
 * failure was reported as "no stored token", whose remedy (create one) is the
 * opposite of the real one (unlock the Keychain).
 */
const TOKEN = "npm_secretsecretsecretsecretsecretsecre";

function securityFails(code: number | string) {
  return async () => {
    throw Object.assign(new Error("security failed"), { code });
  };
}

test("findKeychainToken tells found, absent, locked and unreadable apart", async () => {
  const found = await findKeychainToken("svc", async () => ({
    stdout: `${TOKEN}\n`,
  }));
  expect(found).toEqual({ state: "found", token: TOKEN });
  expect(
    await findKeychainToken("svc", async () => ({ stdout: "\n" })),
  ).toEqual({ state: "absent" });
  expect(await findKeychainToken("svc", securityFails(44))).toEqual({
    state: "absent",
  });
  expect(await findKeychainToken("svc", securityFails(36))).toEqual({
    state: "locked",
    exitCode: 36,
  });
  expect(await findKeychainToken("svc", securityFails("ENOENT"))).toEqual({
    state: "unreadable",
    reason: "security is not available",
  });
  expect(await findKeychainToken("svc", securityFails(51))).toEqual({
    state: "unreadable",
    reason: "security exited 51",
  });
});

test("a locked entry is reported as present with the unlock remedy, never as absent", () => {
  const locked = describeKeychainState(classifyKeychainFailure({ code: 36 }));
  expect(locked).toContain("npm-opum-ai-publish");
  expect(locked).toContain("EXISTS");
  expect(locked).toContain("security exit 36");
  expect(locked).toContain("security unlock-keychain");
  expect(locked).toContain("no token to create");
  expect(locked).not.toContain("create an npm granular access token");
});

test("an absent entry keeps the create-and-store remedy and says nothing about unlocking", () => {
  const absent = describeKeychainState(classifyKeychainFailure({ code: 44 }));
  expect(absent).toContain("create an npm granular access token");
  expect(absent).not.toContain("unlock-keychain");
});

test("any other failure is distinguishable from both absent and locked", () => {
  for (const code of ["ENOENT", 51, undefined]) {
    const text = describeKeychainState(classifyKeychainFailure({ code }));
    expect(text).toContain("could not be checked");
    expect(text).toContain("neither a confirmed absence nor a locked entry");
    expect(text).not.toContain("unlock-keychain");
    expect(text).not.toContain("create an npm granular access token");
  }
});

test("a locked Keychain with NPM_TOKEN set still reports the Keychain state", async () => {
  const result = await resolveToken({
    env: { NPM_TOKEN: "npm_envtoken00000000000000000000000000" },
    findKeychainPassword: async () => ({ state: "locked", exitCode: 36 }),
  });
  expect(result.source).toBe("NPM_TOKEN");
  expect(result.keychain).toEqual({ state: "locked", exitCode: 36 });
});

test("no Keychain state description carries the token value", async () => {
  const states: KeychainState[] = [
    { state: "found" },
    { state: "absent" },
    { state: "locked", exitCode: 36 },
    { state: "unreadable", reason: "security exited 51" },
  ];
  for (const keychain of states)
    expect(describeKeychainState(keychain)).not.toContain(TOKEN);
  const resolved = await resolveToken({
    env: {},
    findKeychainPassword: async () => ({ state: "found", token: TOKEN }),
  });
  expect(JSON.stringify(resolved.keychain)).not.toContain(TOKEN);
  expect(describeKeychainState(resolved.keychain)).not.toContain(TOKEN);
});

test("isPublished is true when npm view resolves the exact version, false only on E404", async () => {
  const calls: unknown[] = [];
  const publishedResult = await isPublished(
    "@opum-ai/tasks-linux-x64",
    "0.6.2",
    {
      execFile: async (...args: unknown[]) => {
        calls.push(args);
        return { stdout: "0.6.2\n", stderr: "" };
      },
    },
  );
  expect(publishedResult).toBe(true);
  expect(calls).toEqual([
    [
      "npm",
      ["view", "@opum-ai/tasks-linux-x64@0.6.2", "version", ...REGISTRY_PINS],
    ],
  ]);

  const unpublishedResult = await isPublished(
    "@opum-ai/tasks-linux-x64",
    "0.6.2",
    {
      execFile: async () => {
        throw new Error("npm ERR! 404 Not Found");
      },
    },
  );
  expect(unpublishedResult).toBe(false);

  // npm 12.1.0's two absences: an unknown version of a known package, and an
  // unknown package. Both carry E404 on stderr, exit 1.
  for (const stderr of [
    "npm error code E404\nnpm error 404 No match found for version 0.6.2\n",
    "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@opum-ai%2ftasks-linux-x64 - Not found\n",
  ])
    expect(
      await isPublished("@opum-ai/tasks-linux-x64", "0.6.2", {
        execFile: async () => {
          throw Object.assign(new Error("Command failed: npm view"), {
            stderr,
          });
        },
      }),
    ).toBe(false);
});

test("isPublished throws on a failed read that is not E404, instead of reading it as absent", async () => {
  // lore-cli LCLI-621: an ETIMEDOUT read as absent turns the pre-flight that
  // relies on this into a no-op.
  await expect(
    isPublished("@opum-ai/tasks-linux-x64", "0.6.2", {
      execFile: async () => {
        throw Object.assign(new Error("Command failed: npm view"), {
          stderr:
            "npm error code ETIMEDOUT\nnpm error network request to https://registry.npmjs.org/@opum-ai%2ftasks-linux-x64 failed, reason: ETIMEDOUT\n",
        });
      },
    }),
  ).rejects.toThrow(
    "could not tell whether @opum-ai/tasks-linux-x64@0.6.2 is on the registry: npm error code ETIMEDOUT",
  );
});

/**
 * QCLI-299. The 0.7.0 failure, made to happen on purpose: a platform package
 * whose write succeeded but which a consumer cannot resolve yet must stop the
 * wrapper, because a wrapper on the registry advertising an
 * optionalDependency that does not resolve installs SUCCESSFULLY and leaves
 * no binary.
 */

const PLATFORMS = [
  { name: "@opum-ai/tasks-darwin-arm64", cwd: "/npm/tasks-darwin-arm64" },
  { name: "@opum-ai/tasks-darwin-x64", cwd: "/npm/tasks-darwin-x64" },
];
const WRAPPER = { name: "@opum-ai/tasks", cwd: "/" };

test("a published-but-not-yet-visible platform package blocks the wrapper publish", async () => {
  const published: string[] = [];

  const outcome = await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: WRAPPER,
    publish: async (target: { name: string }) => {
      published.push(target.name);
    },
    alreadyPublished: async () => false,
    // Every write above returned success; the consumer-side read has not
    // caught up for one of them. That is exactly the 0.7.0 shape.
    gate: async () => ({
      ok: false,
      timedOut: true,
      attempts: 9,
      missing: ["@opum-ai/tasks-darwin-x64"],
    }),
  });

  expect(outcome.ok).toBe(false);
  expect(outcome.wrapperPublished).toBe(false);
  expect(published).toEqual([
    "@opum-ai/tasks-darwin-arm64",
    "@opum-ai/tasks-darwin-x64",
  ]);
  expect(published).not.toContain("@opum-ai/tasks");
});

test("the wrapper is published only after the gate confirms every platform package resolves", async () => {
  const order: string[] = [];

  const outcome = await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: WRAPPER,
    publish: async (target: { name: string }) => {
      order.push(target.name);
    },
    alreadyPublished: async () => false,
    gate: async (names: readonly string[]) => {
      order.push(`gate(${names.length})`);
      return { ok: true, timedOut: false, attempts: 2, missing: [] };
    },
  });

  expect(outcome.ok).toBe(true);
  expect(outcome.wrapperPublished).toBe(true);
  expect(order).toEqual([
    "@opum-ai/tasks-darwin-arm64",
    "@opum-ai/tasks-darwin-x64",
    "gate(2)",
    "@opum-ai/tasks",
  ]);
});

test("a rerun skips what already landed and still gates before the wrapper", async () => {
  const published: string[] = [];

  await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: WRAPPER,
    publish: async (target: { name: string }) => {
      published.push(target.name);
    },
    alreadyPublished: async (name: string) =>
      name === "@opum-ai/tasks-darwin-arm64",
    gate: async () => ({ ok: true, timedOut: false, attempts: 1, missing: [] }),
  });

  expect(published).toEqual(["@opum-ai/tasks-darwin-x64", "@opum-ai/tasks"]);
});

test("a staged package produces the staged outcome with its operator action, not a lag message", async () => {
  const { lines, states } = await describeUnresolvedPackages(
    ["@opum-ai/tasks-darwin-x64"],
    "0.7.0",
    {
      classify: async () => ({
        state: "staged",
        publishedAt: null,
        stageId: "stage_0715",
        evidence: "npm stage list names 0.7.0 as staged",
      }),
    },
  );

  const text = lines.join("\n");
  expect(states).toEqual({ "@opum-ai/tasks-darwin-x64": "staged" });
  expect(text).toContain("staged");
  expect(text).toContain("npm stage approve stage_0715");
  expect(text).not.toContain("read-after-write lag");
  expect(text).not.toContain("not a failed release");
});

/**
 * QCLI-350. The 0.9.0 success line said "@opum-ai/tasks 0.9.0 published and
 * verified (1 check)" while the one check was of the six platform packages
 * against the receipt, and an anonymous read of the wrapper still 404'd.
 */
test("the success line names the platform packages as what the receipt checks verified, and the wrapper's consumer read separately", () => {
  const line = describeVerifiedRelease({
    version: "0.9.0",
    wrapperName: "@opum-ai/tasks",
    platformCount: 6,
    receiptChecks: 1,
    wrapperPublishedAt: "2026-09-18T20:00:00.000Z",
  });
  expect(line).not.toContain("published and verified (");
  expect(line).toContain(
    "the 6 platform packages match the qualification receipt (1 registry check)",
  );
  expect(line).toContain(
    "all 7 tarballs npm serves are byte-identical to the qualified bundle",
  );
  expect(line).toContain(
    "@opum-ai/tasks@0.9.0 resolves for an anonymous consumer (published 2026-09-18T20:00:00.000Z)",
  );
});

test("the staged probe reads a 409 as staged and a success as never-landed", async () => {
  const staged = await diagnoseStaged(
    { name: "@opum-ai/tasks-darwin-x64", cwd: "/npm/tasks-darwin-x64" },
    {
      publish: async () => {
        throw Object.assign(new Error("publish failed"), {
          stderr:
            'npm error 409 Conflict - Cannot publish over previously staged version "0.7.0".',
        });
      },
    },
  );
  expect(staged.state).toBe("staged");

  const neverLanded = await diagnoseStaged(
    { name: "@opum-ai/tasks-darwin-x64", cwd: "/npm/tasks-darwin-x64" },
    { publish: async () => "+ @opum-ai/tasks-darwin-x64@0.7.0" },
  );
  expect(neverLanded.state).toBe("was-absent-now-published");
});

// OTSK-594 / DEC-317 (a1) clause 1. The alias pins the module exactly, so it is
// published only after the module RESOLVES for a consumer: the platform gate's
// reason, one level up.

const ALIAS = { name: "@opum-ai/quest", cwd: "/", version: "9.9.9-rc.1" };
const MODULE = { ...WRAPPER, version: "9.9.9-rc.1" };

test("OTSK-594: the order is platforms, platform gate, module, module gate, alias", async () => {
  const order: string[] = [];
  const outcome = await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: MODULE,
    alias: ALIAS,
    publish: async (target: { name: string }) => {
      order.push(target.name);
    },
    alreadyPublished: async () => false,
    gate: async (names: readonly string[], atVersion?: string) => {
      order.push(`gate(${names.join(",")}${atVersion ? `@${atVersion}` : ""})`);
      return { ok: true, timedOut: false, attempts: 1, missing: [] };
    },
  });
  expect(outcome.ok).toBe(true);
  expect(outcome.aliasPublished).toBe(true);
  expect(order).toEqual([
    "@opum-ai/tasks-darwin-arm64",
    "@opum-ai/tasks-darwin-x64",
    "gate(@opum-ai/tasks-darwin-arm64,@opum-ai/tasks-darwin-x64)",
    "@opum-ai/tasks",
    "gate(@opum-ai/tasks@9.9.9-rc.1)",
    "@opum-ai/quest",
  ]);
});

test("OTSK-594: a module that does not resolve holds the alias back", async () => {
  const published: string[] = [];
  const outcome = await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: MODULE,
    alias: ALIAS,
    publish: async (target: { name: string }) => {
      published.push(target.name);
    },
    alreadyPublished: async () => false,
    // The platforms resolve; the module's write returned but a consumer read
    // does not see it yet.
    gate: async (names: readonly string[]) =>
      names[0] === "@opum-ai/tasks"
        ? {
            ok: false,
            timedOut: true,
            attempts: 9,
            missing: ["@opum-ai/tasks"],
          }
        : { ok: true, timedOut: false, attempts: 1, missing: [] },
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.stage).toBe("module");
  expect(outcome.aliasPublished).toBe(false);
  expect(published).toContain("@opum-ai/tasks");
  expect(published).not.toContain("@opum-ai/quest");
});

test("OTSK-594: a rerun skips an alias already on the registry, after the module gate", async () => {
  const published: string[] = [];
  const gates: string[] = [];
  await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: MODULE,
    alias: ALIAS,
    publish: async (target: { name: string }) => {
      published.push(target.name);
    },
    alreadyPublished: async () => true,
    gate: async (names: readonly string[]) => {
      gates.push(names[0] as string);
      return { ok: true, timedOut: false, attempts: 1, missing: [] };
    },
  });
  expect(published).toEqual([]);
  expect(gates).toEqual(["@opum-ai/tasks-darwin-arm64", "@opum-ai/tasks"]);
});

test("OTSK-594: with no alias the sequence is unchanged and runs one gate", async () => {
  let gates = 0;
  const outcome = await publishPlatformsThenWrapper({
    platforms: PLATFORMS,
    wrapper: WRAPPER,
    publish: async () => {},
    alreadyPublished: async () => false,
    gate: async () => {
      gates += 1;
      return { ok: true, timedOut: false, attempts: 1, missing: [] };
    },
  });
  expect(outcome.ok).toBe(true);
  expect(outcome.aliasPublished).toBeUndefined();
  expect(gates).toBe(1);
});

test("OTSK-594: the alias publishes at its own staged version, and only if it equals the launcher's", () => {
  expect(
    requireAliasStagedWithLauncher({
      launcher: { stagedVersion: "9.9.9-rc.1" },
      alias: { stagedVersion: "9.9.9-rc.1" },
    }),
  ).toBe("9.9.9-rc.1");
  expect(() =>
    requireAliasStagedWithLauncher({
      launcher: { stagedVersion: "9.9.9-rc.1" },
      alias: { stagedVersion: "9.9.9-rc.2" },
    }),
  ).toThrow("they stage together");
  expect(() =>
    requireAliasStagedWithLauncher({
      launcher: { stagedVersion: "9.9.9-rc.1" },
    }),
  ).toThrow("records no alias.stagedVersion");
  expect(() => requireAliasStagedWithLauncher(undefined)).toThrow(
    "records no alias.stagedVersion",
  );
});

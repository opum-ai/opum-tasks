import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  checkFinalLauncherSlot,
  checkServedLauncher,
  type PromotionRecord,
  promote,
  RELEASE_PACKAGES,
  publishFinalLauncher,
  validateRecord,
} from "../scripts/promote-release.mjs";
import { expectedTarballNames } from "../scripts/qualification/e2e-receipt.mjs";
import {
  evaluatePairReceipt,
  PAIR_RECEIPT_KIND,
} from "../scripts/qualification/pair-receipt.mjs";

/**
 * OTSK-594 B2c, DEC-317 (a1) clause 1: the root launcher and the quest alias
 * are packed at X-rc.N, staged, qualified, and then reach `latest` by a fresh
 * publish of X. The alias goes last, only after the module at X resolves for a
 * consumer, and is held to clause 5's version-string-only check like the
 * launcher. Every registry write below goes through a stub that records it,
 * so "was not published" is asserted on the stub, not inferred from a throw.
 */

const VERSION = "9.9.9";
const RC = "9.9.9-rc.1";
const PRIOR = "9.8.0";
const MODULE = "@opum-ai/tasks";
const ALIAS = "@opum-ai/quest";

const record: PromotionRecord = {
  schemaVersion: 1,
  kind: "quest.promotion-record.v1",
  version: VERSION,
  recordedAt: "2026-12-08T00:00:00.000Z",
  packages: RELEASE_PACKAGES.map((name) => ({ name, priorLatest: PRIOR })),
};

function stub(options: { failOn?: string; moduleResolves?: boolean } = {}) {
  const tags = new Map(RELEASE_PACKAGES.map((name) => [name, PRIOR]));
  const calls: string[] = [];
  const setTag = async (name: string, version: string, tag: string) => {
    expect(tag).toBe("latest");
    calls.push(`tag ${name}=${version}`);
    tags.set(name, version);
  };
  const publishLauncher = async () => {
    calls.push(`publish ${MODULE}@${VERSION}`);
    tags.set(MODULE, VERSION);
    return "published";
  };
  const publishAlias = async () => {
    calls.push(`publish ${ALIAS}@${VERSION}`);
    if (options.failOn === ALIAS) throw new Error("E403 on alias publish");
    tags.set(ALIAS, VERSION);
    return "published";
  };
  const gateModule = async () => {
    calls.push("gate module");
    return options.moduleResolves === false
      ? { ok: false, missing: [MODULE] }
      : { ok: true };
  };
  return { tags, calls, setTag, publishLauncher, publishAlias, gateModule };
}

const published = (calls: string[], name: string) =>
  calls.filter((call) => call.startsWith(`publish ${name}@`));

test("RELEASE_PACKAGES is six platforms, the module, then the alias", () => {
  expect(RELEASE_PACKAGES).toHaveLength(8);
  expect(RELEASE_PACKAGES.slice(-2)).toEqual([MODULE, ALIAS]);
  expect(
    RELEASE_PACKAGES.slice(0, 6).every((name) => name.includes("tasks-")),
  ).toBe(true);
});

test("a record written before the alias joined the list is refused, not resumed", () => {
  const old = {
    ...record,
    packages: record.packages.filter((entry) => entry.name !== ALIAS),
  };
  const result = validateRecord(old, { version: VERSION });
  expect(result.ok).toBe(false);
  expect(result.problems.join("\n")).toContain("record names");
});

test("promote order: platforms, the module, the module gate, then the alias", async () => {
  const registry = stub();
  const outcome = await promote({ record, ...registry });
  expect(outcome.ok).toBe(true);
  const last3 = registry.calls.slice(-3);
  expect(last3).toEqual([
    `publish ${MODULE}@${VERSION}`,
    "gate module",
    `publish ${ALIAS}@${VERSION}`,
  ]);
  expect(
    registry.calls.slice(0, 6).every((call) => call.startsWith("tag ")),
  ).toBe(true);
  expect([...registry.tags.values()].every((tag) => tag === VERSION)).toBe(
    true,
  );
});

test("a module gate that fails leaves the alias X UNPUBLISHED: no publish reached the registry", async () => {
  const registry = stub({ moduleResolves: false });
  const outcome = await promote({ record, ...registry });
  expect(outcome.ok).toBe(false);
  if (outcome.ok) return;
  expect(outcome.failed).toBe(ALIAS);
  // The assertion this test exists for: the stub saw no alias publish at all.
  expect(published(registry.calls, ALIAS)).toEqual([]);
  expect(registry.calls).not.toContain(`publish ${ALIAS}@${VERSION}`);
  // The module X was published (immutable) but is back off `latest`; the
  // platforms and the alias read their prior value again.
  expect(published(registry.calls, MODULE)).toHaveLength(1);
  expect(outcome.restored.ok).toBe(true);
  expect([...registry.tags.values()].every((tag) => tag === PRIOR)).toBe(true);
  // Restored by dist-tag moves, never by unpublishing.
  expect(registry.calls.some((call) => /unpublish/i.test(call))).toBe(false);
});

test("an alias publish that fails restores everything, the alias's own latest included", async () => {
  const registry = stub({ failOn: ALIAS });
  const outcome = await promote({ record, ...registry });
  expect(outcome.ok).toBe(false);
  if (outcome.ok) return;
  expect(outcome.failed).toBe(ALIAS);
  expect(outcome.moved).toHaveLength(RELEASE_PACKAGES.length - 1);
  expect(registry.calls).toContain(`tag ${ALIAS}=${PRIOR}`);
  expect([...registry.tags.values()].every((tag) => tag === PRIOR)).toBe(true);
});

test("without an alias publisher or a module gate the promotion refuses and publishes no alias", async () => {
  for (const missing of ["publishAlias", "gateModule"] as const) {
    const registry = stub();
    const args: Record<string, unknown> = { record, ...registry };
    delete args[missing];
    const outcome = await promote(args as Parameters<typeof promote>[0]);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failed).toBe(ALIAS);
    expect(published(registry.calls, ALIAS)).toEqual([]);
    expect([...registry.tags.values()].every((tag) => tag === PRIOR)).toBe(
      true,
    );
  }
});

test("the slot check is per package: absent, qualified, and a foreign X that needs a new version", async () => {
  const holds =
    (ok: boolean, actual: string | null) => async (name: string) => ({
      ok,
      expected: `qualified ${name}`,
      actual,
    });
  const seen: string[] = [];
  const present = async (name: string) => {
    seen.push(name);
    return true;
  };
  expect(
    await checkFinalLauncherSlot({
      version: VERSION,
      finalTarball: "x.tgz",
      name: ALIAS,
      alreadyPublished: async () => false,
    }),
  ).toBe("absent");
  expect(
    await checkFinalLauncherSlot({
      version: VERSION,
      finalTarball: "x.tgz",
      name: ALIAS,
      alreadyPublished: present,
      holds: holds(true, "sha512-a"),
    }),
  ).toBe("qualified");
  expect(seen).toEqual([ALIAS]);
  await expect(
    checkFinalLauncherSlot({
      version: VERSION,
      finalTarball: "x.tgz",
      name: ALIAS,
      alreadyPublished: present,
      holds: holds(false, "sha512-foreign"),
    }),
  ).rejects.toThrow(
    `${ALIAS}@${VERSION} is already on the registry as sha512-foreign`,
  );
  await expect(
    checkFinalLauncherSlot({
      version: VERSION,
      finalTarball: "x.tgz",
      name: ALIAS,
      alreadyPublished: present,
      holds: holds(false, null),
    }),
  ).rejects.toThrow("re-run the promotion at the same version");
});

test("publishing the alias: a failed recheck writes nothing; an already-qualified X only moves the tag", async () => {
  const writes: string[] = [];
  const base = {
    version: VERSION,
    finalTarball: "alias.tgz",
    name: ALIAS,
    publish: async (t: string) => void writes.push(`publish ${t}`),
    setTag: async (n: string, v: string) => void writes.push(`tag ${n}=${v}`),
  };
  await expect(
    publishFinalLauncher({
      ...base,
      recheck: async () => ({ ok: false, problems: ["drift"] }),
      alreadyPublished: async () => false,
    }),
  ).rejects.toThrow(`substitution check for ${ALIAS} no longer holds`);
  expect(writes).toEqual([]);
  const how = await publishFinalLauncher({
    ...base,
    recheck: async () => ({ ok: true, problems: [] }),
    alreadyPublished: async () => true,
    holds: async () => ({ ok: true, expected: "e", actual: "e" }),
  });
  expect(how).toContain("tag moved");
  expect(writes).toEqual([`tag ${ALIAS}=${VERSION}`]);
  await publishFinalLauncher({
    ...base,
    recheck: async () => ({ ok: true, problems: [] }),
    alreadyPublished: async () => false,
  });
  expect(writes.at(-1)).toBe("publish alias.tgz");
});

test("the served-alias check reads the alias rc, runs the alias role, and names the alias in its refusals", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "otsk594-served-"));
  const rc = join(dir, "rc.tgz");
  await writeFile(rc, "rc bytes");
  const specs: string[] = [];
  const roles: unknown[] = [];
  const result = await checkServedLauncher({
    version: VERSION,
    launcherVersion: RC,
    name: ALIAS,
    qualifiedRc: rc,
    finalTarball: "final.tgz",
    download: async (spec: string) => {
      specs.push(spec);
      return rc;
    },
    checkEquivalence: async (args: { role?: string }) => {
      roles.push(args.role);
      return { ok: false, problems: ["pin is not 9.9.9"] };
    },
  });
  expect(specs).toEqual([`${ALIAS}@${RC}`]);
  expect(roles).toEqual(["alias"]);
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual(["alias: pin is not 9.9.9"]);
  // The launcher's default is unchanged: role is not passed.
  const launcherRoles: unknown[] = [];
  await checkServedLauncher({
    version: VERSION,
    launcherVersion: RC,
    qualifiedRc: rc,
    finalTarball: "final.tgz",
    download: async () => rc,
    checkEquivalence: async (args: { role?: string }) => {
      launcherRoles.push(args.role);
      return { ok: true, problems: [] };
    },
  });
  expect(launcherRoles).toEqual([undefined]);
});

// Pair receipt: the alias is one of the eight staged tarballs.
const names = expectedTarballNames(VERSION, RC);
const integrity = (name: string) => `sha512-${name}`;
const HEAD = "a".repeat(40);
const observed = (without?: string) => ({
  gitHead: null,
  commit: HEAD,
  commitSource: "tag",
  integrities: Object.fromEntries(
    names.filter((n) => n !== without).map((n) => [n, integrity(n)]),
  ),
});
const pairReceipt = (without?: string) => ({
  schemaVersion: 1,
  kind: PAIR_RECEIPT_KIND,
  pair: {
    lore: { version: VERSION, commit: "b".repeat(40), tarballs: {} },
    quest: {
      version: VERSION,
      commit: HEAD,
      launcherVersion: RC,
      tarballs: Object.fromEntries(
        names
          .filter((n) => n !== without)
          .map((n) => [
            n,
            { sha256: "c".repeat(64), distIntegrity: integrity(n) },
          ]),
      ),
    },
  },
  installedFrom: {
    quest: { source: "registry" },
    lore: { source: "registry" },
  },
  verdict: "QUALIFIED",
});

test("the pair receipt names the alias at its rc, and refuses without it or on a different digest", () => {
  const alias = names.find((n) => n.startsWith("opum-ai-quest-")) as string;
  expect(alias).toBe(`opum-ai-quest-${RC}.tgz`);
  expect(
    evaluatePairReceipt(pairReceipt(), {
      version: VERSION,
      observed: observed(),
    }).ok,
  ).toBe(true);
  const missing = evaluatePairReceipt(pairReceipt(alias), {
    version: VERSION,
    observed: observed(),
  });
  expect(missing.ok).toBe(false);
  expect(missing.problems.join("\n")).toContain(
    `${alias}: not in the pair receipt`,
  );
  const unserved = evaluatePairReceipt(pairReceipt(), {
    version: VERSION,
    observed: observed(alias),
  });
  expect(unserved.ok).toBe(false);
  expect(unserved.problems.join("\n")).toContain(`${alias}: qualified`);
});

const source = await readFile(
  join(import.meta.dir, "..", "scripts", "promote-release.mjs"),
  "utf8",
);

test("main: both final slots are checked before the record is written and any tag moves", () => {
  const at = (needle: string) => {
    const index = source.indexOf(needle);
    expect({ needle, found: index > -1 }).toEqual({ needle, found: true });
    return index;
  };
  const sequence = [
    "name: ALIAS,\n      qualifiedRc: qualified.launcher.alias.stagedTarball",
    "[ALIAS, qualified.launcher.alias.final.path]",
    'flag: "wx"',
    "const gateModule = async",
    "await promote({",
  ].map(at);
  expect([...sequence].sort((a, b) => a - b)).toEqual(sequence);
});

test("main: the module gate reads the module's integrity and consumer visibility, not a write", () => {
  const gate = source.slice(
    source.indexOf("const gateModule = async"),
    source.indexOf("console.log(", source.indexOf("const gateModule = async")),
  );
  expect(gate).toContain("verifyFinalLauncher({");
  expect(gate).toContain(
    "waitForConsumerVisibility([LAUNCHER], record.version)",
  );
});

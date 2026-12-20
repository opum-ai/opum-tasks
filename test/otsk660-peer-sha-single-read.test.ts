import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  checkPairBreakingBump,
  LORE,
  LORE_SHA_ENV,
  loreRefFromEnvironment,
  pairLoreRef,
} from "../scripts/check-breaking-bump.mjs";
import {
  PEER,
  PEER_SHA_ENV,
  peerFromEnvironment,
  peerReadArgs,
  readPeerVersion,
} from "../scripts/qualification/version-parity.mjs";

/**
 * OTSK-660 N2 (from #75's Opus review): the release run resolves
 * opum-ai/opum-context dev ONCE to a 40-hex SHA, prints it, and passes it via
 * OPUM_CONTEXT_SHA to BOTH peer gates (version-parity and check-breaking-bump
 * --pair), so the two gates in one job cannot read different commits.
 */

const SHA = "c".repeat(40);
const repo = join(import.meta.dir, "..");

test("both gates accept the same once-resolved peer commit from OPUM_CONTEXT_SHA", async () => {
  expect(PEER_SHA_ENV).toBe("OPUM_CONTEXT_SHA");
  expect(LORE_SHA_ENV).toBe(PEER_SHA_ENV);
  // Defaults unchanged when the variable is unset.
  expect(peerFromEnvironment({})).toEqual(PEER);
  expect(loreRefFromEnvironment({})).toBeNull();
  expect(pairLoreRef({ environment: {} })).toBe(LORE.ref);

  const peer = peerFromEnvironment({ [PEER_SHA_ENV]: SHA });
  expect(peer).toEqual({ ...PEER, ref: SHA });
  expect(peerReadArgs(peer).at(-1)).toBe(
    `repos/opum-ai/opum-context/contents/package.json?ref=${SHA}`,
  );
  let seenArgs: readonly string[] = [];
  const read = await readPeerVersion({
    peer,
    execFile: async (_command, args) => {
      seenArgs = args;
      return {
        stdout: JSON.stringify({
          name: "@opum-ai/context",
          version: "1.0.0",
        }),
      };
    },
  });
  expect(read).toMatchObject({ version: "1.0.0" });
  expect(seenArgs.at(-1)).toBe(
    `repos/opum-ai/opum-context/contents/package.json?ref=${SHA}`,
  );

  expect(loreRefFromEnvironment({ [LORE_SHA_ENV]: SHA })).toBe(SHA);
  expect(pairLoreRef({ environment: { [LORE_SHA_ENV]: SHA } })).toBe(SHA);
  // An explicit --lore-ref still wins over the environment.
  expect(
    pairLoreRef({ flagRef: "dev", environment: { [LORE_SHA_ENV]: SHA } }),
  ).toBe("dev");

  // The pair check reads exactly the SHA pairLoreRef returned.
  let readRef: string | undefined;
  const result = await checkPairBreakingBump({
    loreRef: pairLoreRef({ environment: { [LORE_SHA_ENV]: SHA } }),
    read: async ({ ref }) => {
      readRef = ref;
      return {
        text: "## [1.0.0] - 2026-12-11\n\n### Added\n\n- a note\n",
        ref,
        sha: SHA,
      };
    },
  });
  expect(readRef).toBe(SHA);
  expect(result.loreRef).toBe(SHA);
  expect(result.loreSha).toBe(SHA);
});

test("both gates refuse a malformed OPUM_CONTEXT_SHA instead of falling back to the branch", () => {
  for (const bad of ["", "dev", "c".repeat(39), "C".repeat(40), `${SHA}\n`]) {
    expect(() => peerFromEnvironment({ [PEER_SHA_ENV]: bad })).toThrow(
      /40-hex commit SHA/,
    );
    expect(() => loreRefFromEnvironment({ [LORE_SHA_ENV]: bad })).toThrow(
      /40-hex commit SHA/,
    );
    expect(() => pairLoreRef({ environment: { [LORE_SHA_ENV]: bad } })).toThrow(
      /40-hex commit SHA/,
    );
  }
});

test("release.yml resolves opum-ai/opum-context dev once, prints it, and passes it via env to both gates", async () => {
  const workflow = await readFile(
    join(repo, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const stepAt = (name: string) => {
    const at = workflow.indexOf(`- name: ${name}`);
    if (at === -1) throw new Error(`release.yml has no step named ${name}`);
    const next = workflow.indexOf("\n      - ", at + 5);
    return workflow.slice(at, next === -1 ? undefined : next);
  };
  const resolve = stepAt(
    "Resolve opum-ai/opum-context dev to one commit (OTSK-660 N2)",
  );
  const parity = stepAt("Gate on lore/quest version parity");
  const bump = stepAt("Gate the pair's bump level on both CHANGELOGs");

  expect(resolve).toContain("id: peer");
  expect(resolve).toContain(
    'gh api "repos/opum-ai/opum-context/commits/dev" --jq',
  );
  expect(resolve).toContain("40-hex commit");
  expect(resolve).toContain(
    'echo "opum-ai/opum-context dev resolves to ${sha}"',
  );
  expect(resolve).toContain('echo "sha=${sha}" >> "$GITHUB_OUTPUT"');
  // No expression interpolation in the run body (DEC-240 (4)).
  expect(resolve.slice(resolve.indexOf("run: |"))).not.toContain("${{");

  const envLine = "OPUM_CONTEXT_SHA: ${{ steps.peer.outputs.sha }}";
  expect(parity).toContain(envLine);
  expect(parity).toContain(
    "run: node scripts/qualification/version-parity.mjs --require",
  );
  expect(bump).toContain(envLine);
  expect(bump).toContain("run: node scripts/check-breaking-bump.mjs --pair");
  // Positive control: exactly the two gates consume the resolved SHA, and the
  // resolve step runs before both of them.
  const consumers = [
    ...workflow.matchAll(
      /\n\s+OPUM_CONTEXT_SHA: \$\{\{ steps\.peer\.outputs\.sha \}\}/g,
    ),
  ];
  expect(consumers).toHaveLength(2);
  const at = (block: string) => workflow.indexOf(block);
  expect(at(resolve)).toBeLessThan(at(parity));
  expect(at(parity)).toBeLessThan(at(bump));
});

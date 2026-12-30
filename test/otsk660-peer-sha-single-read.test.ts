import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCommand } from "./helpers/spawn";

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
const DEV_SHA = "d".repeat(40);
const repo = join(import.meta.dir, "..");
const node = Bun.which("node") ?? "node";
const PARITY = join(repo, "scripts", "qualification", "version-parity.mjs");
const BUMP = join(repo, "scripts", "check-breaking-bump.mjs");
const COMMENTS = join(repo, "scripts", "changelog-comments.mjs");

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

/**
 * OTSK-686 N1: spawn both CLIs with a stub `gh` first on PATH and
 * OPUM_CONTEXT_SHA set, so the N2 wiring in main() itself is exercised, not
 * only the helper functions. The stub answers `dev` with a different commit so
 * a mutated copy that ignores the environment cannot accidentally pass the
 * `ref=<sha>` assertion.
 */
async function stageStubGh() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "otsk686-")));
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const log = join(dir, "gh-argv.log");
  await writeFile(log, "");
  const changelogFile = join(dir, "peer-changelog.md");
  const packageVersion = JSON.parse(
    await readFile(join(repo, "package.json"), "utf8"),
  ).version;
  const previous = packageVersion === "0.0.1" ? "0.0.0" : "0.0.1";
  await writeFile(
    changelogFile,
    [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      `## [${packageVersion}] - 2026-12-11`,
      "",
      "### Changed",
      "",
      "- A peer note.",
      "",
      `## [${previous}] - 2026-01-01`,
      "",
      "### Fixed",
      "",
      "- Earlier.",
      "",
    ].join("\n"),
  );
  const gh = join(bin, "gh");
  await writeFile(
    gh,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_GH_LOG"
case "$*" in
  *"/contents/package.json"*)
    printf '{"name":"@opum-ai/context","version":"%s"}' "$STUB_VERSION"
    ;;
  *"/commits/${SHA}"*)
    printf '%s\\n' "$STUB_SHA"
    ;;
  *"/commits/dev"*)
    printf '%s\\n' "$STUB_DEV_SHA"
    ;;
  *"/contents/CHANGELOG.md"*)
    cat "$STUB_CHANGELOG_FILE"
    ;;
  *)
    echo "unexpected gh args: $*" >&2
    exit 1
    ;;
esac
`,
  );
  await chmod(gh, 0o755);
  return { dir, bin, log, changelogFile, packageVersion };
}

function stubEnv(stub: Awaited<ReturnType<typeof stageStubGh>>, extra = {}) {
  return {
    ...process.env,
    PATH: `${stub.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    STUB_GH_LOG: stub.log,
    STUB_VERSION: stub.packageVersion,
    STUB_SHA: SHA,
    STUB_DEV_SHA: DEV_SHA,
    STUB_CHANGELOG_FILE: stub.changelogFile,
    ...extra,
  };
}

test.skipIf(process.platform === "win32")(
  "version-parity CLI reads the OPUM_CONTEXT_SHA commit, not dev (OTSK-686 N1)",
  async () => {
    const stub = await stageStubGh();
    try {
      const result = runCommand([node, PARITY, "--require"], {
        env: stubEnv(stub, { OPUM_CONTEXT_SHA: SHA }),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `opum-context ${stub.packageVersion} (opum-ai/opum-context@${SHA}:package.json)`,
      );
      const log = await readFile(stub.log, "utf8");
      expect(log).toContain(
        `repos/opum-ai/opum-context/contents/package.json?ref=${SHA}`,
      );
      expect(log).not.toContain("ref=dev");
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "check-breaking-bump --pair CLI reads the peer CHANGELOG at OPUM_CONTEXT_SHA and names the sha once (OTSK-686 N1, N5)",
  async () => {
    const stub = await stageStubGh();
    try {
      const result = runCommand([node, BUMP, "--pair"], {
        env: stubEnv(stub, { OPUM_CONTEXT_SHA: SHA }),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const log = await readFile(stub.log, "utf8");
      expect(log).toContain(`repos/opum-ai/opum-context/commits/${SHA}`);
      expect(log).toContain(
        `repos/opum-ai/opum-context/contents/CHANGELOG.md?ref=${SHA}`,
      );
      expect(log).not.toContain("ref=dev");
      // N5: the summary names the peer ref once, not "repo@<sha> (<sha>)".
      expect(result.stdout).toContain(`Read at opum-ai/opum-context@${SHA}.`);
      expect(result.stdout).not.toContain(`(${SHA})`);
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "both CLIs exit 2 on a malformed OPUM_CONTEXT_SHA without calling gh (OTSK-686 N1)",
  async () => {
    const stub = await stageStubGh();
    try {
      for (const bad of ["dev", "c".repeat(39), "C".repeat(40)]) {
        const parity = runCommand([node, PARITY, "--require"], {
          env: stubEnv(stub, { OPUM_CONTEXT_SHA: bad }),
        });
        expect(parity.exitCode, bad).toBe(2);
        expect(parity.stderr).toContain("40-hex commit SHA");
        const bump = runCommand([node, BUMP, "--pair"], {
          env: stubEnv(stub, { OPUM_CONTEXT_SHA: bad }),
        });
        expect(bump.exitCode, bad).toBe(2);
        expect(bump.stderr).toContain("40-hex commit SHA");
      }
      expect(await readFile(stub.log, "utf8")).toBe("");
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "mutation control: a version-parity copy whose main() ignores OPUM_CONTEXT_SHA fails the ref=<sha> assertion (OTSK-686 N1)",
  async () => {
    const stub = await stageStubGh();
    try {
      const mutantRoot = join(stub.dir, "mutant-parity");
      const target = join(
        mutantRoot,
        "scripts",
        "qualification",
        "version-parity.mjs",
      );
      await mkdir(join(mutantRoot, "scripts", "qualification"), {
        recursive: true,
      });
      const original = await readFile(PARITY, "utf8");
      const mutated = original.replace(
        "const peer = peerFromEnvironment();",
        "const peer = PEER;",
      );
      expect(mutated).not.toBe(original);
      await writeFile(target, mutated);
      await writeFile(
        join(mutantRoot, "package.json"),
        JSON.stringify({
          name: "@opum-ai/tasks",
          version: stub.packageVersion,
        }),
      );
      const result = runCommand([node, target, "--require"], {
        env: stubEnv(stub, { OPUM_CONTEXT_SHA: SHA }),
      });
      // The mutant still answers cleanly, but reads dev instead of the pin.
      expect(result.exitCode, result.stderr).toBe(0);
      const log = await readFile(stub.log, "utf8");
      expect(log).toContain("contents/package.json?ref=dev");
      expect(log.includes(`ref=${SHA}`)).toBe(false);
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "mutation control: a check-breaking-bump copy whose main() ignores OPUM_CONTEXT_SHA fails the ref=<sha> assertion (OTSK-686 N1)",
  async () => {
    const stub = await stageStubGh();
    try {
      const mutantRoot = join(stub.dir, "mutant-bump");
      const target = join(mutantRoot, "scripts", "check-breaking-bump.mjs");
      await mkdir(join(mutantRoot, "scripts"), { recursive: true });
      const original = await readFile(BUMP, "utf8");
      const mutated = original.replace(
        "loreRef = pairLoreRef({ flagRef: refFlag.value });",
        "loreRef = refFlag.value ?? LORE.ref;",
      );
      expect(mutated).not.toBe(original);
      await writeFile(target, mutated);
      // The copied script imports its one local module, which is
      // dependency-free by design and is staged beside it.
      await writeFile(
        join(mutantRoot, "scripts", "changelog-comments.mjs"),
        await readFile(COMMENTS),
      );
      await writeFile(
        join(mutantRoot, "package.json"),
        JSON.stringify({ version: stub.packageVersion }),
      );
      await writeFile(
        join(mutantRoot, "CHANGELOG.md"),
        [
          "# Changelog",
          "",
          "## Unreleased",
          "",
          `## ${stub.packageVersion}`,
          "",
          "### Fixed",
          "",
          "- A note.",
          "",
        ].join("\n"),
      );
      const result = runCommand([node, target, "--pair"], {
        env: stubEnv(stub, { OPUM_CONTEXT_SHA: SHA }),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const log = await readFile(stub.log, "utf8");
      expect(log).toContain("commits/dev");
      expect(log).toContain(`contents/CHANGELOG.md?ref=${DEV_SHA}`);
      expect(log.includes(`ref=${SHA}`)).toBe(false);
    } finally {
      await rm(stub.dir, { recursive: true, force: true });
    }
  },
);

test("release.yml's pair-gate comment states the empty-section refusal (OTSK-686 N5)", async () => {
  const workflow = await readFile(
    join(repo, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const anchor = workflow.indexOf("an unreadable or sectionless CHANGELOG");
  expect(anchor).toBeGreaterThan(-1);
  const comment = workflow.slice(anchor, anchor + 400);
  expect(comment).toContain("empty Unreleased or version section refuses");
});

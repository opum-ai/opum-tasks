import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CONTROL_SOURCE_COMMIT,
  CONTROL_SOURCE_REPO,
  checkAttestations,
  checkSlsaCommitBinding,
} from "../scripts/qualification/require-attestations.mjs";

/**
 * OTSK-623 PR A / ODOC-664 A (opum-ai/opum-doc#2319, #2321) and DEC-331 (a5)
 * (opum-ai/opum-doc#2331). On the DEC-331 route the signed SLSA attestation
 * replaces the unsigned npm gitHead, so the G3 verify step must REFUSE, for
 * every one of the seven packages, when (1) no attestation is present, (2) the
 * predicateType is not SLSA v1, (3) the source repository is not the releasing
 * one, or (4) the source commit is not the proven SHA. Offline: the registry
 * view and the attestation-document fetch are both injected.
 */

const repoRoot = join(import.meta.dir, "..");
const SLSA = "https://slsa.dev/provenance/v1";
const NPM_PUBLISH =
  "https://github.com/npm/attestation/tree/main/specs/publish/v0.1";
const SOURCE_REPO = "opum-ai/opum-tasks";
const SOURCE_COMMIT = "a".repeat(40);
const CONTROL_SPEC = "@opum-ai/lore@0.6.0";
const LORE_URL =
  "https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2flore@0.6.0";
const VERSION = "1.0.0";
const LAUNCHER = "1.0.0-rc.1";
const PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
];
// The seven packages the release makes live: the launcher alias plus the six
// platform packages, exactly as release-verify.yml's G3 step lists them.
const PACKAGES = [
  `@opum-ai/tasks@${LAUNCHER}`,
  ...PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}@${VERSION}`),
];
const urlFor = (spec: string) =>
  `https://registry.npmjs.org/-/npm/v1/attestations/${spec.replace("/", "%2f")}`;

interface StatementOptions {
  repository?: string;
  commits?: string[];
}

function statement({
  repository = `https://github.com/${SOURCE_REPO}`,
  commits = [SOURCE_COMMIT],
}: StatementOptions = {}) {
  return {
    predicateType: SLSA,
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { repository } },
        resolvedDependencies: commits.map((commit) => ({
          digest: { gitCommit: commit },
        })),
      },
    },
  };
}

const entryOf = (predicateType: string, payload: unknown) => ({
  predicateType,
  bundle: {
    dsseEnvelope: {
      payload: Buffer.from(JSON.stringify(payload)).toString("base64"),
    },
  },
});
const slsaEntry = (payload: unknown) => entryOf(SLSA, payload);
const docOf = (...entries: unknown[]) => ({ attestations: entries });
const slsaDoc = (options?: StatementOptions) =>
  docOf(slsaEntry(statement(options)));
const loreDoc = slsaDoc({
  repository: `https://github.com/${CONTROL_SOURCE_REPO}`,
  commits: [CONTROL_SOURCE_COMMIT],
});

function fetchFor(documents: Record<string, unknown>) {
  return async (url: string) => {
    if (!(url in documents)) throw new Error(`unexpected fetch ${url}`);
    return documents[url];
  };
}

/** Run the gate for one required package; `taskDocument: null` means absent. */
async function runPackage(
  spec: string,
  taskDocument: unknown,
  overrides: Record<string, unknown> = {},
) {
  const url = urlFor(spec);
  const errors: string[] = [];
  const logs: string[] = [];
  const documents: Record<string, unknown> = { [LORE_URL]: loreDoc };
  if (taskDocument !== null) documents[url] = taskDocument;
  const options = {
    required: [spec],
    control: CONTROL_SPEC,
    sourceRepo: SOURCE_REPO,
    sourceCommit: SOURCE_COMMIT,
    view: async (args: readonly string[]) => {
      const read = args[1] ?? "";
      if (read !== CONTROL_SPEC && taskDocument === null) return "";
      const readUrl = read === CONTROL_SPEC ? LORE_URL : urlFor(read);
      return JSON.stringify([
        { url: readUrl, provenance: { predicateType: SLSA } },
      ]);
    },
    fetchJson: fetchFor(documents),
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
    ...overrides,
  };
  const code = await checkAttestations(
    options as Parameters<typeof checkAttestations>[0],
  );
  return { code, errors, logs };
}

// --- DEC-331 (a5): every package, all four refusals, red and green ---------

for (const spec of PACKAGES) {
  test(`${spec}: matching repo and commit passes`, async () => {
    expect((await runPackage(spec, slsaDoc())).code).toBe(0);
  });

  test(`${spec}: no attestation refuses`, async () => {
    const { code, errors } = await runPackage(spec, null);
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("no dist.attestations");
  });

  test(`${spec}: a non-SLSA predicateType refuses`, async () => {
    // The doc's ONLY entry is the npm-publish predicate: nothing else to read.
    const { code, errors } = await runPackage(
      spec,
      docOf(entryOf(NPM_PUBLISH, { predicate: {} })),
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("found 0");
  });

  test(`${spec}: a wrong source repository refuses`, async () => {
    const { code, errors } = await runPackage(
      spec,
      slsaDoc({ repository: "https://github.com/opum-ai/opum-tasks-fork" }),
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain(
      "is not https://github.com/opum-ai/opum-tasks",
    );
  });

  test(`${spec}: a wrong source commit refuses`, async () => {
    const { code, errors } = await runPackage(
      spec,
      slsaDoc({ commits: ["b".repeat(40)] }),
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("is not the expected");
  });
}

test("one bad package among all seven refuses the whole run", async () => {
  const bad = PACKAGES[PACKAGES.length - 1] as string;
  const documents: Record<string, unknown> = { [LORE_URL]: loreDoc };
  for (const spec of PACKAGES) {
    documents[urlFor(spec)] =
      spec === bad ? slsaDoc({ commits: ["b".repeat(40)] }) : slsaDoc();
  }
  const errors: string[] = [];
  const code = await checkAttestations({
    required: PACKAGES,
    control: CONTROL_SPEC,
    sourceRepo: SOURCE_REPO,
    sourceCommit: SOURCE_COMMIT,
    view: async (args: readonly string[]) => {
      const read = args[1] ?? "";
      const url = read === CONTROL_SPEC ? LORE_URL : urlFor(read);
      return JSON.stringify([{ url, provenance: { predicateType: SLSA } }]);
    },
    fetchJson: fetchFor(documents),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain(bad);
});

// --- structural refusals and the validated comparand -----------------------

test("a missing gitCommit is refused, not treated as an empty match", async () => {
  const { code, errors } = await runPackage(
    `@opum-ai/tasks-darwin-arm64@${VERSION}`,
    docOf(
      slsaEntry({
        predicate: {
          buildDefinition: {
            externalParameters: {
              workflow: { repository: `https://github.com/${SOURCE_REPO}` },
            },
            resolvedDependencies: [{ digest: {} }],
          },
        },
      }),
    ),
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("no digest.gitCommit");
});

test("two SLSA entries are refused (exactly one is required)", async () => {
  const { code, errors } = await runPackage(
    PACKAGES[0] as string,
    docOf(slsaEntry(statement()), slsaEntry(statement())),
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("exactly one");
});

test("an empty expected commit refuses (usage error, not a silent skip)", async () => {
  const { code, errors } = await runPackage(PACKAGES[0] as string, slsaDoc(), {
    sourceCommit: "",
  });
  expect(code).toBe(2);
  expect(errors.join("\n")).toContain("--source-commit");
});

test("empty or malformed expected repository/commit values refuse", () => {
  const cases = [
    { expectedRepository: "", expectedCommit: SOURCE_COMMIT },
    { expectedRepository: "not-a-slug", expectedCommit: SOURCE_COMMIT },
    { expectedRepository: SOURCE_REPO, expectedCommit: "" },
    { expectedRepository: SOURCE_REPO, expectedCommit: "A".repeat(40) },
  ];
  for (const c of cases) {
    expect(checkSlsaCommitBinding({ document: slsaDoc(), ...c }).ok).toBe(
      false,
    );
  }
});

// --- the control, judged against its own pin --------------------------------

test("the control passes against its own pin while the releaser values differ", async () => {
  const { code, logs } = await runPackage(PACKAGES[0] as string, slsaDoc());
  expect(code).toBe(0);
  expect(logs.join("\n")).toContain(
    `${CONTROL_SOURCE_REPO}@${CONTROL_SOURCE_COMMIT}`,
  );
  // The control's source is NOT the releaser's: this is the whole point.
  expect(CONTROL_SOURCE_REPO).not.toBe(SOURCE_REPO);
  expect(CONTROL_SOURCE_COMMIT).not.toBe(SOURCE_COMMIT);
});

test("the negative control trips when the checker is mutated to always match", async () => {
  const { code, errors } = await runPackage(PACKAGES[0] as string, slsaDoc(), {
    bindingCheck: () => ({ ok: true }),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("negative control PASSED");
  expect(errors.join("\n")).toContain("cannot refuse");
});

test("the positive control trips when the checker always refuses", async () => {
  const { code, errors } = await runPackage(PACKAGES[0] as string, slsaDoc(), {
    bindingCheck: () => ({ ok: false, problem: "mutated to refuse" }),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("positive control");
  expect(errors.join("\n")).toContain("did not bind");
});

// --- the workflow wiring and the AC 3 refusals that must survive -----------

test("the G3 step binds to the proven SHA, never github.sha or HEAD", async () => {
  const verify = await readFile(
    join(repoRoot, ".github", "workflows", "release-verify.yml"),
    "utf8",
  );
  expect(verify).toContain('--source-repo "${GITHUB_REPOSITORY}"');
  expect(verify).toContain('--source-commit "${PROVEN_SHA}"');
  expect(verify).toContain("PROVEN_SHA: ${{ steps.staging.outputs.sha }}");
  expect(verify).toContain('--control "@opum-ai/lore@0.6.0"');
  expect(verify).toContain("opum-doc#2321");
  expect(verify).toContain("opum-doc#2331");
  expect(verify).toContain("ODOC-664");
  // The remaining --post call belongs to PR B, not this change.
  expect(verify).toContain("release-provenance.mjs --post");
});

test("the AC 3 tag-peel refusals are still present", async () => {
  const [release, verify, pair, publish] = await Promise.all([
    readFile(join(repoRoot, ".github", "workflows", "release.yml"), "utf8"),
    readFile(
      join(repoRoot, ".github", "workflows", "release-verify.yml"),
      "utf8",
    ),
    readFile(
      join(repoRoot, "scripts", "qualification", "pair-receipt.mjs"),
      "utf8",
    ),
    readFile(join(repoRoot, "scripts", "publish-release.mjs"), "utf8"),
  ]);
  // release.yml:86 -- tag peel equals the dispatched commit.
  expect(release).toContain('[ "$sha" != "${GITHUB_SHA}" ]');
  // release-verify.yml:107-113 -- the run's head_sha equals the tag peel.
  expect(verify).toContain('--head-sha "$tag_sha"');
  // release-verify.yml:141 -- the proven sha equals the dispatched commit.
  expect(verify).toContain('[ "$PROVEN_SHA" = "$DISPATCHED_SHA" ]');
  // pair-receipt.mjs:96-99 -- the receipt commit equals the tag peel.
  expect(pair).toContain(
    "!observed.commit || quest.commit !== observed.commit",
  );
  // publish-release.mjs:255-258 -- the qualification run head equals the peel.
  expect(publish).toContain("run.head_sha !== commit");
});

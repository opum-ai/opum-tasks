import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { packageNames } from "../scripts/qualification/bundle-integrity.mjs";
import {
  CONTROL_SOURCE_COMMIT,
  CONTROL_SOURCE_REPO,
  PROMOTED_PACKAGE_COUNT,
  REQUIRED_PACKAGE_COUNT,
  checkAttestations,
  checkSlsaCommitBinding,
  expectedPromotedSpecs,
  expectedRequiredSpecs,
  fetchRegistryJson,
  purlForSpec,
} from "../scripts/qualification/require-attestations.mjs";

/**
 * OTSK-623 PR B1 / ODOC-664 A (opum-ai/opum-doc#2319, #2321), DEC-331 (a5)
 * (opum-ai/opum-doc#2331). On the DEC-331 route the signed SLSA attestation
 * replaces the unsigned npm gitHead, so the G3 verify step must REFUSE, for
 * every one of the seven packages, when (1) no attestation is present, (2) the
 * predicateType is not SLSA v1, (3) the source repository is not the releasing
 * one, or (4) the source commit is not the proven SHA. B1 also pins the
 * package SET, parses the fetch URL, and binds the statement SUBJECT (purl and
 * sha512) to the served dist.integrity. Offline: the registry view and the
 * attestation-document fetch are both injected.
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

const INTEGRITY_HEX = "ab".repeat(64);
const INTEGRITY_SRI = `sha512-${Buffer.from(INTEGRITY_HEX, "hex").toString("base64")}`;
const OTHER_INTEGRITY_HEX = "cd".repeat(64);

interface StatementOptions {
  spec?: string;
  repository?: string;
  commits?: string[];
  subjectName?: string;
  subjectDigest?: string | null;
  subjectCount?: number;
}

function statement({
  spec = PACKAGES[0] as string,
  repository = `https://github.com/${SOURCE_REPO}`,
  commits = [SOURCE_COMMIT],
  subjectName = purlForSpec(spec) as string,
  subjectDigest = INTEGRITY_HEX,
  subjectCount = 1,
}: StatementOptions = {}) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: SLSA,
    subject: Array.from({ length: subjectCount }, () => ({
      name: subjectName,
      digest: subjectDigest === null ? {} : { sha512: subjectDigest },
    })),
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
  spec: CONTROL_SPEC,
  repository: `https://github.com/${CONTROL_SOURCE_REPO}`,
  commits: [CONTROL_SOURCE_COMMIT],
});

function fetchFor(documents: Record<string, unknown>) {
  return async (url: string) => {
    if (!(url in documents)) throw new Error(`unexpected fetch ${url}`);
    return documents[url];
  };
}

/** Direct binding verdict with the default expected spec and integrity. */
function bind(document: unknown, overrides: Record<string, unknown> = {}) {
  return checkSlsaCommitBinding({
    document,
    expectedRepository: SOURCE_REPO,
    expectedCommit: SOURCE_COMMIT,
    spec: PACKAGES[0] as string,
    expectedIntegrity: INTEGRITY_SRI,
    ...overrides,
  } as Parameters<typeof checkSlsaCommitBinding>[0]);
}

/** view serving dist.integrity for any spec, and a dist.attestations entry. */
const serveView =
  (absent: string | null = null) =>
  async (args: readonly string[]) => {
    const read = args[1] ?? "";
    if (args[2] === "dist.integrity") return INTEGRITY_SRI;
    if (read === absent) return "";
    const url = read === CONTROL_SPEC ? LORE_URL : urlFor(read);
    return JSON.stringify([{ url, provenance: { predicateType: SLSA } }]);
  };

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
  const code = await checkAttestations({
    required: [spec],
    control: CONTROL_SPEC,
    sourceRepo: SOURCE_REPO,
    sourceCommit: SOURCE_COMMIT,
    // This is the focused test path: it deliberately omits the release set.
    skipReleaseSetCheck: true,
    view: serveView(taskDocument === null ? spec : null),
    fetchJson: fetchFor(documents),
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
    ...overrides,
  } as Parameters<typeof checkAttestations>[0]);
  return { code, errors, logs };
}

/** Run a whole required set against an expected set (the CLI release guard).
 * `documentsOverride` lets a case corrupt one package's document. */
async function runSet(
  required: string[],
  expectedSpecs: string[],
  documentsOverride: Record<string, unknown> = {},
) {
  const documents: Record<string, unknown> = { [LORE_URL]: loreDoc };
  for (const spec of PACKAGES) documents[urlFor(spec)] = slsaDoc({ spec });
  Object.assign(documents, documentsOverride);
  const errors: string[] = [];
  const code = await checkAttestations({
    required,
    control: CONTROL_SPEC,
    sourceRepo: SOURCE_REPO,
    sourceCommit: SOURCE_COMMIT,
    expectedSpecs,
    view: serveView(),
    fetchJson: fetchFor(documents),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  return { code, errors };
}

const expectedFor = () =>
  expectedRequiredSpecs({
    version: VERSION,
    launcherVersion: LAUNCHER,
  }) as string[];

// --- DEC-331 (a5): every package, all four refusals, red and green ---------

for (const spec of PACKAGES) {
  test(`${spec}: matching repo, commit, subject and integrity passes`, async () => {
    expect((await runPackage(spec, slsaDoc({ spec }))).code).toBe(0);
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
      slsaDoc({
        spec,
        repository: "https://github.com/opum-ai/opum-tasks-fork",
      }),
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain(
      "is not https://github.com/opum-ai/opum-tasks",
    );
  });

  test(`${spec}: a wrong source commit refuses`, async () => {
    const { code, errors } = await runPackage(
      spec,
      slsaDoc({ spec, commits: ["b".repeat(40)] }),
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("is not the expected");
  });
}

// --- N1: the release package set -------------------------------------------

test("the release expected set is the launcher plus six platforms", () => {
  expect(expectedFor()).toEqual(PACKAGES);
  expect(expectedFor()).toHaveLength(REQUIRED_PACKAGE_COUNT);
  expect(
    expectedRequiredSpecs({ version: "", launcherVersion: LAUNCHER }),
  ).toBeNull();
});

test("the exact release package set passes", async () => {
  const { code } = await runSet(PACKAGES, expectedFor());
  expect(code).toBe(0);
});

test("one bad package among all seven refuses the whole run", async () => {
  // The LAST spec is corrupted: a loop that only checks requiredList[0] would
  // still pass, so this port from #52 keeps the whole-list loop honest.
  const bad = PACKAGES[PACKAGES.length - 1] as string;
  const { code, errors } = await runSet(PACKAGES, expectedFor(), {
    [urlFor(bad)]: slsaDoc({ spec: bad, commits: ["b".repeat(40)] }),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain(bad);
});

test("a duplicate required spec refuses", async () => {
  const required = [...PACKAGES.slice(0, 6), PACKAGES[0] as string];
  const { code, errors } = await runSet(required, expectedFor());
  expect(code).toBe(2);
  expect(errors.join("\n")).toContain("repeats a package");
});

test("a missing package refuses", async () => {
  const { code, errors } = await runSet(PACKAGES.slice(0, 6), expectedFor());
  expect(code).toBe(2);
  expect(errors.join("\n")).toContain("names 6 packages");
});

test("a wrong version refuses", async () => {
  const required = PACKAGES.map((spec, index) =>
    index === 1 ? spec.replace(`@${VERSION}`, "@9.9.9") : spec,
  );
  const { code, errors } = await runSet(required, expectedFor());
  expect(code).toBe(2);
  expect(errors.join("\n")).toContain("which the release does not make live");
});

test("an extra package refuses", async () => {
  const required = [...PACKAGES, "@opum-ai/tasks-extra@1.0.0"];
  const { code, errors } = await runSet(required, expectedFor());
  expect(code).toBe(2);
  expect(errors.join("\n")).toContain("names 8 packages");
});

test("a version or launcher outside the release shapes refuses", () => {
  for (const options of [
    { version: "1.0", launcherVersion: LAUNCHER },
    { version: "v1.0.0", launcherVersion: LAUNCHER },
    { version: "1.0.0", launcherVersion: "2.0.0-rc.1" },
    { version: "1.0.0", launcherVersion: "1.0.0-rc.0" },
    { version: "1.0.0", launcherVersion: "1.0.0-rc.01" },
  ]) {
    expect(expectedRequiredSpecs(options)).toBeNull();
  }
});

// --- OTSK-614 RULING 4: the promoted (final) mode ---------------------------

// The eight packages a promoted release serves at X: launcher, alias, six
// platforms -- every one at the release version, no rc.
const PROMOTED = [
  `@opum-ai/tasks@${VERSION}`,
  `@opum-ai/quest@${VERSION}`,
  ...PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}@${VERSION}`),
];

test("RULING 4: the promoted expected set is launcher, alias and six platforms, all at X", () => {
  expect(expectedPromotedSpecs({ version: VERSION })).toEqual(PROMOTED);
  expect(expectedPromotedSpecs({ version: VERSION })).toHaveLength(
    PROMOTED_PACKAGE_COUNT,
  );
  for (const bad of ["1.0", "v1.0.0", "", "1.0.0-rc.1"]) {
    expect(expectedPromotedSpecs({ version: bad })).toBeNull();
  }
});

test("RULING 4: the exact promoted set passes, and a set without the alias refuses", async () => {
  const documents: Record<string, unknown> = { [LORE_URL]: loreDoc };
  for (const spec of PROMOTED) documents[urlFor(spec)] = slsaDoc({ spec });
  const errors: string[] = [];
  const run = (required: string[], docs = documents) =>
    checkAttestations({
      required,
      control: CONTROL_SPEC,
      sourceRepo: SOURCE_REPO,
      sourceCommit: SOURCE_COMMIT,
      expectedSpecs: expectedPromotedSpecs({ version: VERSION }) as string[],
      view: serveView(),
      fetchJson: fetchFor(docs),
      log: () => {},
      error: (line: string) => errors.push(line),
    });

  expect(await run(PROMOTED)).toBe(0);
  errors.length = 0;

  // The staged seven (no alias) under the promoted expected set refuses: the
  // release makes all eight live once promoted.
  const withoutAlias = PROMOTED.filter(
    (spec) => !spec.startsWith("@opum-ai/quest@"),
  );
  expect(await run(withoutAlias)).toBe(2);
  expect(errors.join("\n")).toContain(
    "the release makes 8 live (1 launcher + 1 alias + 6 platforms)",
  );
  errors.length = 0;

  // One bad package among the eight refuses the whole promoted run.
  const bad = PROMOTED[PROMOTED.length - 1] as string;
  const badDocs = {
    ...documents,
    [urlFor(bad)]: slsaDoc({ spec: bad, commits: ["b".repeat(40)] }),
  };
  expect(await run(PROMOTED, badDocs)).toBe(1);
  expect(errors.join("\n")).toContain(bad);
});

test("RULING 4: the CLI promotes with --mode promoted and refuses mixed inputs", () => {
  const script = join(
    repoRoot,
    "scripts",
    "qualification",
    "require-attestations.mjs",
  );
  const base = (extra: string[]) =>
    spawnSync(
      process.execPath,
      [
        script,
        "--source-repo",
        SOURCE_REPO,
        "--source-commit",
        SOURCE_COMMIT,
        "--control",
        CONTROL_SPEC,
        ...extra,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, npm_config_registry: "http://127.0.0.1:9/" },
      },
    );

  // Promoted mode takes the release version and no launcher rc.
  const mixed = base([
    "--mode",
    "promoted",
    "--release-version",
    VERSION,
    "--launcher-version",
    LAUNCHER,
    ...PROMOTED.flatMap((spec) => ["--require", spec]),
  ]);
  expect(mixed.status).toBe(2);
  expect(mixed.stderr).toContain(
    "--launcher-version is the staged mode's X-rc.N input",
  );

  // Seven requires under promoted mode refuse before any registry read.
  const seven = base([
    "--mode",
    "promoted",
    "--release-version",
    VERSION,
    ...PROMOTED.slice(1).flatMap((spec) => ["--require", spec]),
  ]);
  expect(seven.status).toBe(2);
  expect(seven.stderr).toContain("the release makes 8 live");

  // An unknown --mode is refused by name.
  const bogus = base(["--mode", "final", "--release-version", VERSION]);
  expect(bogus.status).toBe(2);
  expect(bogus.stderr).toContain("--mode must be staged or promoted");
});

test("checkAttestations fails closed without the release set", async () => {
  const errors: string[] = [];
  const code = await checkAttestations({
    required: [PACKAGES[0] as string],
    control: CONTROL_SPEC,
    sourceRepo: SOURCE_REPO,
    sourceCommit: SOURCE_COMMIT,
    view: serveView(),
    fetchJson: fetchFor({ [LORE_URL]: loreDoc }),
    log: () => {},
    error: (line: string) => errors.push(line),
    // Deliberately omit the release set to prove the runtime fail-closed path.
  } as unknown as Parameters<typeof checkAttestations>[0]);
  expect(code).toBe(2);
  expect(errors.join("\n")).toContain(
    "expectedSpecs is required unless skipReleaseSetCheck is true",
  );
});

test("skipReleaseSetCheck must be exactly true", async () => {
  for (const value of ["true", 1]) {
    const code = await checkAttestations({
      required: [PACKAGES[0] as string],
      control: CONTROL_SPEC,
      sourceRepo: SOURCE_REPO,
      sourceCommit: SOURCE_COMMIT,
      skipReleaseSetCheck: value,
      view: serveView(),
      fetchJson: fetchFor({ [LORE_URL]: loreDoc }),
      log: () => {},
      error: () => {},
    } as unknown as Parameters<typeof checkAttestations>[0]);
    expect(code).toBe(2);
  }
});

test("no CLI flag maps to skipReleaseSetCheck", async () => {
  const script = await readFile(
    join(repoRoot, "scripts", "qualification", "require-attestations.mjs"),
    "utf8",
  );
  // main() is the CLI path: it must never set the focused-test opt-out.
  const mainSource = script.slice(script.indexOf("async function main("));
  expect(mainSource).not.toContain("skipReleaseSet");
});

// --- N2: the attestation URL is parsed, not prefix-matched -----------------

for (const [name, badUrl, message] of [
  [
    "a lookalike host",
    "https://registry.npmjs.org.evil/-/npm/v1/attestations/x",
    'host "registry.npmjs.org.evil" is not registry.npmjs.org',
  ],
  [
    "userinfo with a user",
    "https://u@registry.npmjs.org/-/npm/v1/attestations/x",
    "carries userinfo",
  ],
  [
    "userinfo with a password",
    "https://u:p@registry.npmjs.org/-/npm/v1/attestations/x",
    "carries userinfo",
  ],
  [
    "http",
    "http://registry.npmjs.org/-/npm/v1/attestations/x",
    "protocol http: is not https",
  ],
  [
    "a different path",
    "https://registry.npmjs.org/some/other/path",
    'path "/some/other/path" is not under /-/npm/v1/attestations/',
  ],
  [
    "a non-default port",
    "https://registry.npmjs.org:8443/-/npm/v1/attestations/x",
    'host "registry.npmjs.org:8443" is not registry.npmjs.org',
  ],
  ["not a URL", "not a url", "is not a URL"],
] as const) {
  test(`an attestation url with ${name} refuses`, async () => {
    const { code, errors } = await runPackage(
      PACKAGES[0] as string,
      slsaDoc({ spec: PACKAGES[0] as string }),
      {
        view: async (args: readonly string[]) => {
          const read = args[1] ?? "";
          if (args[2] === "dist.integrity") {
            return INTEGRITY_SRI;
          }
          const url = read === CONTROL_SPEC ? LORE_URL : badUrl;
          return JSON.stringify([{ url, provenance: { predicateType: SLSA } }]);
        },
        // The bad url must never be fetched.
        fetchJson: fetchFor({ [LORE_URL]: loreDoc }),
      },
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain(message);
  });
}

test("the fetched URL is the parsed href (host case normalized)", async () => {
  const normalized = urlFor(PACKAGES[0] as string);
  const upperHost = normalized.replace(
    "registry.npmjs.org",
    "REGISTRY.NPMJS.ORG",
  );
  const { code } = await runPackage(
    PACKAGES[0] as string,
    slsaDoc({ spec: PACKAGES[0] as string }),
    {
      view: async (args: readonly string[]) => {
        const read = args[1] ?? "";
        if (args[2] === "dist.integrity") return INTEGRITY_SRI;
        const url = read === CONTROL_SPEC ? LORE_URL : upperHost;
        return JSON.stringify([{ url, provenance: { predicateType: SLSA } }]);
      },
      // Only the NORMALIZED href is fetchable: proves href was fetched.
      fetchJson: fetchFor({
        [LORE_URL]: loreDoc,
        [normalized]: slsaDoc({ spec: PACKAGES[0] as string }),
      }),
    },
  );
  expect(code).toBe(0);
});

test("the registry fetch refuses redirects", async () => {
  const original = globalThis.fetch;
  let seen: RequestInit | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    seen = init;
    return { ok: true, json: async () => ({}) };
  }) as unknown as typeof fetch;
  try {
    await fetchRegistryJson(
      "https://registry.npmjs.org/-/npm/v1/attestations/x",
    );
  } finally {
    globalThis.fetch = original;
  }
  expect(seen?.redirect).toBe("error");
});

test("dist.integrity as a JSON array refuses", async () => {
  const { code, errors } = await runPackage(
    PACKAGES[0] as string,
    slsaDoc({ spec: PACKAGES[0] as string }),
    {
      view: async (args: readonly string[]) => {
        const read = args[1] ?? "";
        if (args[2] === "dist.integrity") {
          return JSON.stringify([INTEGRITY_SRI]);
        }
        const url = read === CONTROL_SPEC ? LORE_URL : urlFor(read);
        return JSON.stringify([{ url, provenance: { predicateType: SLSA } }]);
      },
    },
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("was a JSON array/object");
});

test("more than one sha512 SRI refuses", () => {
  for (const expectedIntegrity of [
    `${INTEGRITY_SRI} ${INTEGRITY_SRI}`,
    `sha512-!!!! ${INTEGRITY_SRI}`,
  ]) {
    expect(bind(slsaDoc(), { expectedIntegrity }).ok).toBe(false);
  }
});

test("a single short sha512 SRI refuses", () => {
  const shortSri = `sha512-${Buffer.from("ab".repeat(32), "hex").toString("base64")}`;
  const verdict = bind(slsaDoc(), { expectedIntegrity: shortSri });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("served dist.integrity is unreadable");
});

test("a control-only run with an unreadable integrity fails", async () => {
  const errors: string[] = [];
  const code = await checkAttestations({
    required: [],
    control: CONTROL_SPEC,
    skipReleaseSetCheck: true,
    view: async (args: readonly string[]) => {
      if (args[2] === "dist.integrity") return "";
      return JSON.stringify([
        { url: LORE_URL, provenance: { predicateType: SLSA } },
      ]);
    },
    fetchJson: fetchFor({ [LORE_URL]: loreDoc }),
    log: () => {},
    error: (line: string) => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("dist.integrity is unreadable");
});

test("fetchRegistryJson throws on a non-ok response", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: false,
    status: 500,
    statusText: "boom",
  })) as unknown as typeof fetch;
  try {
    let rejected = "";
    try {
      await fetchRegistryJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/x",
      );
    } catch (thrown) {
      rejected = thrown instanceof Error ? thrown.message : String(thrown);
    }
    expect(rejected).toContain("500 boom");
  } finally {
    globalThis.fetch = original;
  }
});

// --- the statement subject binds the served tarball -------------------------

test("the purl matches the measured lore@0.6.0 subject", () => {
  expect(purlForSpec(CONTROL_SPEC)).toBe("pkg:npm/%40opum-ai/lore@0.6.0");
});

test("a subject purl for another package refuses", () => {
  const verdict = bind(
    slsaDoc({ subjectName: purlForSpec("opum-ai/other@1.0.0") as string }),
  );
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("is not the required");
});

test("a missing subject refuses", () => {
  const verdict = bind(slsaDoc({ subjectCount: 0 }));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("no subject");
});

test("extra subjects refuse", () => {
  const verdict = bind(slsaDoc({ subjectCount: 2 }));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("expected exactly one");
});

test("a subject that is not an object refuses", () => {
  const verdict = bind(docOf(slsaEntry({ ...statement(), subject: [null] })));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("subject is not an object");
});

test("a subject with no name refuses", () => {
  const verdict = bind(
    docOf(
      slsaEntry({
        ...statement(),
        subject: [{ digest: { sha512: INTEGRITY_HEX } }],
      }),
    ),
  );
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("subject names no package");
});

test("an unparsable expected spec refuses", () => {
  const verdict = bind(slsaDoc(), { spec: "not-a-spec" });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("is not <name>@<version>");
});

test("a missing subject digest refuses", () => {
  const verdict = bind(slsaDoc({ subjectDigest: null }));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("no sha512 digest");
});

test("a subject digest that is not the served integrity refuses", () => {
  const verdict = bind(slsaDoc({ subjectDigest: OTHER_INTEGRITY_HEX }));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("is not the served dist.integrity");
});

test("an uppercase subject digest refuses (exact lowercase hex only)", () => {
  const verdict = bind(slsaDoc({ subjectDigest: INTEGRITY_HEX.toUpperCase() }));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("not 128 lowercase hex");
});

test("a mixed-case subject digest refuses", () => {
  const mixed =
    INTEGRITY_HEX.slice(0, 64) + INTEGRITY_HEX.slice(64).toUpperCase();
  const verdict = bind(slsaDoc({ subjectDigest: mixed }));
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("not 128 lowercase hex");
});

test("the checker's refusals name the commit and the repository", () => {
  const commitVerdict = bind(slsaDoc(), { expectedCommit: "0".repeat(40) });
  expect(commitVerdict.ok).toBe(false);
  expect(commitVerdict.problem).toContain("commit");
  const repoVerdict = bind(slsaDoc(), {
    expectedRepository: "opum-ai/opum-tasks-fork",
  });
  expect(repoVerdict.ok).toBe(false);
  expect(repoVerdict.problem).toContain("repository");
});

test("an unreadable served integrity refuses", () => {
  const verdict = bind(slsaDoc(), { expectedIntegrity: "" });
  expect(verdict.ok).toBe(false);
  expect(verdict.problem).toContain("served dist.integrity is unreadable");
});

test("an unreadable dist.integrity fails the run", async () => {
  const { code, errors } = await runPackage(
    PACKAGES[0] as string,
    slsaDoc({ spec: PACKAGES[0] as string }),
    {
      view: async (args: readonly string[]) => {
        const read = args[1] ?? "";
        if (args[2] === "dist.integrity") return "";
        const url = read === CONTROL_SPEC ? LORE_URL : urlFor(read);
        return JSON.stringify([{ url, provenance: { predicateType: SLSA } }]);
      },
    },
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("dist.integrity is unreadable");
});

// --- the decoded statement, the npm shape, and the fetch host --------------

test("a SLSA label over a non-SLSA statement refuses", async () => {
  const { code, errors } = await runPackage(
    PACKAGES[0] as string,
    docOf(
      slsaEntry({ ...statement(), predicateType: "https://example/other" }),
    ),
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("decoded statement predicateType");
});

test("a decoded statement with the wrong _type refuses", async () => {
  const { code, errors } = await runPackage(
    PACKAGES[0] as string,
    docOf(slsaEntry({ ...statement(), _type: "https://example/other" })),
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("decoded statement _type");
});

const bareView = async (args: readonly string[]) => {
  const read = args[1] ?? "";
  if (args[2] === "dist.integrity") return INTEGRITY_SRI;
  const url = read === CONTROL_SPEC ? LORE_URL : urlFor(read);
  return JSON.stringify({ url, provenance: { predicateType: SLSA } });
};

test("a bare {url, provenance} dist.attestations object passes", async () => {
  const { code } = await runPackage(
    PACKAGES[0] as string,
    slsaDoc({ spec: PACKAGES[0] as string }),
    { view: bareView },
  );
  expect(code).toBe(0);
});

test("a dist.attestations object with no url refuses", async () => {
  const { code, errors } = await runPackage(
    PACKAGES[0] as string,
    slsaDoc({ spec: PACKAGES[0] as string }),
    {
      view: async (args: readonly string[]) => {
        if (args[2] === "dist.integrity") {
          return INTEGRITY_SRI;
        }
        return JSON.stringify({ provenance: { predicateType: SLSA } });
      },
    },
  );
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("names no attestation url");
});

// --- structural refusals and the validated comparand -----------------------

test("a missing gitCommit is refused, not treated as an empty match", async () => {
  const spec = `@opum-ai/tasks-darwin-arm64@${VERSION}`;
  const { code, errors } = await runPackage(
    spec,
    docOf(
      slsaEntry({
        _type: "https://in-toto.io/Statement/v1",
        predicateType: SLSA,
        subject: [
          {
            name: purlForSpec(spec),
            digest: { sha512: INTEGRITY_HEX },
          },
        ],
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
    docOf(
      slsaEntry(statement()),
      slsaEntry(statement({ spec: PACKAGES[0] as string })),
    ),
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
    { expectedRepository: SOURCE_REPO, expectedCommit: "abc123" },
  ];
  for (const c of cases) {
    expect(bind(slsaDoc(), c).ok).toBe(false);
  }
});

test("repository case and a .git suffix are refused (strict URL equality)", () => {
  for (const repository of [
    "https://github.com/opum-ai/OPUM-TASKS",
    "https://github.com/opum-ai/opum-tasks.git",
  ]) {
    expect(bind(slsaDoc({ repository })).ok).toBe(false);
  }
});

test("a short actual commit is refused", () => {
  expect(bind(slsaDoc({ commits: ["abc123"] })).ok).toBe(false);
});

test("an uppercase actual commit is refused", () => {
  expect(bind(slsaDoc({ commits: [SOURCE_COMMIT.toUpperCase()] })).ok).toBe(
    false,
  );
});

test("a malformed or missing DSSE payload refuses", () => {
  const missing = docOf({ predicateType: SLSA, bundle: {} });
  const malformed = docOf({
    predicateType: SLSA,
    bundle: {
      dsseEnvelope: { payload: Buffer.from("not json").toString("base64") },
    },
  });
  for (const [document, message] of [
    [missing, "no bundle.dsseEnvelope.payload"],
    [malformed, "not base64-encoded JSON"],
  ] as const) {
    const verdict = bind(document);
    expect(verdict.ok).toBe(false);
    expect(verdict.problem).toContain(message);
  }
});

test("a statement missing workflow or repository refuses", () => {
  const base = {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: SLSA,
  };
  const noWorkflow = docOf(
    slsaEntry({
      ...base,
      predicate: {
        buildDefinition: {
          resolvedDependencies: [{ digest: { gitCommit: SOURCE_COMMIT } }],
        },
      },
    }),
  );
  const noRepository = docOf(
    slsaEntry({
      ...base,
      predicate: {
        buildDefinition: {
          externalParameters: { workflow: {} },
          resolvedDependencies: [{ digest: { gitCommit: SOURCE_COMMIT } }],
        },
      },
    }),
  );
  for (const [document, message] of [
    [noWorkflow, "no predicate.buildDefinition.externalParameters.workflow"],
    [noRepository, "names no workflow.repository"],
  ] as const) {
    const verdict = bind(document);
    expect(verdict.ok).toBe(false);
    expect(verdict.problem).toContain(message);
  }
});

test("an empty attestation document refuses", () => {
  const empty = bind({ attestations: [] });
  expect(empty.ok).toBe(false);
  expect(empty.problem).toContain("found 0");
  const noArray = bind({});
  expect(noArray.ok).toBe(false);
  expect(noArray.problem).toContain("no attestations array");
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

test("a negative control refused for the wrong reason trips", async () => {
  // Required and positive pass; the commit negative refuses but names nothing
  // about the commit, so the control proves nothing and must trip.
  let call = 0;
  const checker = () => {
    call += 1;
    return call <= 2
      ? { ok: true }
      : { ok: false, problem: "refused for some other reason" };
  };
  const { code, errors } = await runPackage(PACKAGES[0] as string, slsaDoc(), {
    bindingCheck: checker,
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("wrong reason");
});

test("the subject negative control trips when a digest mismatch is accepted", async () => {
  let call = 0;
  const checker = () => {
    call += 1;
    if (call <= 2) return { ok: true }; // required + positive control
    if (call === 3) return { ok: false, problem: "commit mismatch" };
    if (call === 4) return { ok: false, problem: "repository mismatch" };
    return { ok: true }; // subject negative must NOT be accepted
  };
  const { code, errors } = await runPackage(PACKAGES[0] as string, slsaDoc(), {
    bindingCheck: checker,
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain(
    "mismatched-subject negative control PASSED",
  );
});

test("the subject negative control refused for the wrong reason trips", async () => {
  let call = 0;
  const checker = () => {
    call += 1;
    if (call <= 2) return { ok: true };
    if (call === 3) return { ok: false, problem: "commit mismatch" };
    if (call === 4) return { ok: false, problem: "repository mismatch" };
    // The subject arm is refused, but not for the digest the tightened regex
    // requires, so the control proves nothing.
    return { ok: false, problem: "refused for another reason" };
  };
  const { code, errors } = await runPackage(PACKAGES[0] as string, slsaDoc(), {
    bindingCheck: checker,
  });
  expect(code).toBe(1);
  expect(errors.join("\n")).toContain("wrong reason");
});

// --- the workflow wiring and the AC 3 refusals that must survive -----------

test("the G3 step requires exactly the seven released packages", async () => {
  const verify = await readFile(
    join(repoRoot, ".github", "workflows", "release-verify.yml"),
    "utf8",
  );
  // Pin the step's own --require names to the source of truth. Deleting one
  // line must go red here, not merely shrink the run.
  const step = verify.slice(
    verify.indexOf("Verify attestations bind"),
    verify.indexOf("\n  stage-alias:"),
  );
  const names = [...step.matchAll(/--require "(@opum-ai\/[^"@]+)@[^"]+"/g)].map(
    (match) => match[1] as string,
  );
  expect(names).toEqual(packageNames({ includeAlias: false }));
  expect(names).toHaveLength(REQUIRED_PACKAGE_COUNT);
  expect(step).toContain('--release-version "${version}"');
  expect(step).toContain('--launcher-version "${launcher}"');
});

test("the CLI refuses fewer than seven --require packages", () => {
  const script = join(
    repoRoot,
    "scripts",
    "qualification",
    "require-attestations.mjs",
  );
  // Fails before any registry read, so this needs no network.
  const result = spawnSync(
    process.execPath,
    [
      script,
      "--source-repo",
      SOURCE_REPO,
      "--source-commit",
      SOURCE_COMMIT,
      "--release-version",
      VERSION,
      "--launcher-version",
      LAUNCHER,
      "--control",
      CONTROL_SPEC,
      "--require",
      PACKAGES[0] as string,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, npm_config_registry: "http://127.0.0.1:9/" },
    },
  );
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    `the release makes ${REQUIRED_PACKAGE_COUNT} live`,
  );
});

test("the CLI refuses a duplicate --require package", () => {
  const script = join(
    repoRoot,
    "scripts",
    "qualification",
    "require-attestations.mjs",
  );
  const args = [script];
  for (const spec of [...PACKAGES.slice(0, 6), PACKAGES[0] as string]) {
    args.push("--require", spec);
  }
  const result = spawnSync(
    process.execPath,
    [
      ...args,
      "--source-repo",
      SOURCE_REPO,
      "--source-commit",
      SOURCE_COMMIT,
      "--release-version",
      VERSION,
      "--launcher-version",
      LAUNCHER,
      "--control",
      CONTROL_SPEC,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, npm_config_registry: "http://127.0.0.1:9/" },
    },
  );
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("repeats a package");
});

test("the CLI refuses a repeated --release-version or --launcher-version", () => {
  const script = join(
    repoRoot,
    "scripts",
    "qualification",
    "require-attestations.mjs",
  );
  const base = [
    script,
    "--source-repo",
    SOURCE_REPO,
    "--source-commit",
    SOURCE_COMMIT,
    "--control",
    CONTROL_SPEC,
    ...PACKAGES.flatMap((spec) => ["--require", spec]),
  ];
  const cases = [
    ["--release-version", VERSION, "--release-version", VERSION],
    ["--launcher-version", LAUNCHER, "--launcher-version", LAUNCHER],
  ];
  for (const repeated of cases) {
    const result = spawnSync(
      process.execPath,
      [
        ...base,
        "--release-version",
        VERSION,
        "--launcher-version",
        LAUNCHER,
        ...repeated,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, npm_config_registry: "http://127.0.0.1:9/" },
      },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("at most once");
  }
});

test("the CLI refuses a missing --release-version or --launcher-version", () => {
  const script = join(
    repoRoot,
    "scripts",
    "qualification",
    "require-attestations.mjs",
  );
  const base = [
    script,
    "--source-repo",
    SOURCE_REPO,
    "--source-commit",
    SOURCE_COMMIT,
    "--control",
    CONTROL_SPEC,
    ...PACKAGES.flatMap((spec) => ["--require", spec]),
  ];
  const cases = [
    ["--release-version", VERSION],
    ["--launcher-version", LAUNCHER],
  ];
  for (const present of cases) {
    const result = spawnSync(process.execPath, [...base, ...present], {
      encoding: "utf8",
      env: { ...process.env, npm_config_registry: "http://127.0.0.1:9/" },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("are required with --require");
  }
});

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
  // OTSK-623 AC1 (PR B2): the --post call and the token it alone read are gone.
  expect(verify).not.toContain("release-provenance.mjs --post");
  expect(verify).not.toContain("E2E_RECEIPT_READ_TOKEN");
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

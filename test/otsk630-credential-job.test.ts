import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { load } from "js-yaml";

import {
  ATTEST_JOB,
  attestJobProblems,
  CREDENTIAL_JOB,
  CREDENTIAL_JOB_KEY,
  credentialJobProblems,
  GUARD_SHA256,
  guardOf,
  PREFLIGHT_JOB,
  printPins,
  RELEASE_VERIFY_PROFILE,
} from "../scripts/qualification/credential-job-guard.mjs";
import {
  deploymentPoliciesProblems,
  EXPECTED_DEPLOYMENT_POLICIES,
} from "../scripts/qualification/environment-policy.mjs";
import {
  buildPlan,
  parseSha256Lines,
  stageSpecs,
} from "../scripts/qualification/stage-plan.mjs";

/**
 * DEC-331 (a7), OTSK-630: release.yml's credential job has no checkout and
 * runs no repository code. Every guard in the ruling has a RED case (a mutated
 * workflow or a hostile runtime) and a GREEN case (the real workflow, the clean
 * runtime). The structural half runs the scanner over mutated copies of the
 * real file; the runtime half executes the job's own guard and stage text under
 * bash against stub binaries.
 */

// Each executed-step case spawns bash, node and python; the loop cases do ten.
setDefaultTimeout(60_000);

const repo = join(import.meta.dir, "..");
const releaseText = readFileSync(
  join(repo, ".github", "workflows", "release.yml"),
  "utf8",
);

const bash = Bun.which("bash") ?? "bash";
const realNode = realpathSync(Bun.which("node") ?? "node");

/**
 * The 2026-12-10 incident: another repository's test fixture overwrote the host
 * node and bun with a 27-byte `#!/usr/bin/env bash` / `exit 0` stub through a
 * symlinked fixture directory. The mechanical guard now lives in the test
 * preload (test/preload-symlink-guard.ts): it refuses to start on a stub, it
 * re-checks both binaries after every test in every suite, and it refuses a
 * symlink or hard link outside os.tmpdir() and this repository. Nothing in this
 * file links a host binary or module tree; module trees are copied (see
 * npmTwelveTree below).
 */

/**
 * Create-only write (N4): remove any previous file, then write with `wx`, so a
 * fixture can never silently overwrite something it did not expect to exist.
 */
function createFile(file: string, content: string): void {
  rmSync(file, { force: true });
  writeFileSync(file, content, { flag: "wx" });
}

/** The credential job's text, from `  publish:` to the next two-space key. */
const publishBlock = (text: string): string => {
  const start = text.indexOf(`\n  ${CREDENTIAL_JOB_KEY}:\n`) + 1;
  const rest = text.slice(start);
  const next = /\n {2}[a-z][a-z-]*:\n/.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
};

/** The workflow with one edit applied inside the credential job only. */
const mutated = (edit: (job: string) => string): string => {
  const job = publishBlock(releaseText);
  const edited = edit(job);
  expect(edited, "the mutation changed nothing").not.toBe(job);
  return releaseText.replace(job, edited);
};

const refused = (text: string, needle: string | RegExp, why: string) => {
  const problems = credentialJobProblems(text);
  expect(problems.length, `${why}: nothing refused`).toBeGreaterThan(0);
  expect(
    problems.some((p: string) =>
      typeof needle === "string" ? p.includes(needle) : needle.test(p),
    ),
    `${why}: ${JSON.stringify(problems)}`,
  ).toBe(true);
};

// --- AC1/AC2: shape --------------------------------------------------------

test("OTSK-630 green: the real release.yml credential job is exactly the pinned job", () => {
  expect(credentialJobProblems(releaseText)).toEqual([]);
});

// --- OTSK-727: a dry run must never enter the credential job ---------------

test("OTSK-727 red: the job condition is a && list of allowed parts, with inputs.publish == true among them", () => {
  // The pins are updated to match each mutation, so the allowed-part check is
  // the ONLY difference left -- the same isolation as the node-script pin
  // test. Every case runs before the one assertion, so a failure shows every
  // case that is not refused as expected.
  const withPins = (text: string) => {
    const doc = load(text) as {
      jobs: { publish: { if?: string } };
    };
    return credentialJobProblems(text, {
      pins: { ...CREDENTIAL_JOB, if: doc.jobs.publish.if },
    });
  };
  const CONJUNCT =
    'the job condition must carry inputs.publish == true as one && conjunct: publish=false (boolean or the string "false"), an empty input and a missing input must never run the credential job';
  const notAllowed = (part: string) =>
    `the job condition part ${JSON.stringify(part)} is not allowed: every && part is exactly !cancelled(), startsWith(github.ref, 'refs/tags/v'), inputs.publish == true or needs.<job>.result == 'success'`;
  const cases: [string, string, string, string[]][] = [
    ["the conjunct removed", "inputs.publish == true && ", "", [CONJUNCT]],
    [
      "a bare input, truthy for the string false",
      "inputs.publish == true",
      "inputs.publish",
      [notAllowed("inputs.publish"), CONJUNCT],
    ],
    [
      "a negated comparison, true for a missing input",
      "inputs.publish == true",
      "inputs.publish != false",
      [notAllowed("inputs.publish != false"), CONJUNCT],
    ],
    [
      "an || directly beside the clause",
      "inputs.publish == true",
      "inputs.publish == true || github.ref == 'refs/tags/v'",
      [
        notAllowed("inputs.publish == true || github.ref == 'refs/tags/v'"),
        CONJUNCT,
      ],
    ],
    [
      "an || at the start of the condition",
      "!cancelled() && ",
      "github.ref_type == 'tag' || !cancelled() && ",
      [notAllowed("github.ref_type == 'tag' || !cancelled()")],
    ],
    [
      "an || at the end of the condition",
      "needs.plan.result == 'success'\"",
      "needs.plan.result == 'success' || github.ref_type == 'tag'\"",
      [
        notAllowed(
          "needs.plan.result == 'success' || github.ref_type == 'tag'",
        ),
      ],
    ],
    [
      "an || inside brackets",
      "inputs.publish == true",
      "(inputs.publish == true || github.ref_type == 'tag')",
      [
        notAllowed("(inputs.publish == true || github.ref_type == 'tag')"),
        CONJUNCT,
      ],
    ],
    [
      "the clause inside a negated bracket",
      "inputs.publish == true",
      "!(inputs.publish == true)",
      [notAllowed("!(inputs.publish == true)"), CONJUNCT],
    ],
    [
      "the clause inside a string literal",
      "inputs.publish == true",
      "'a && inputs.publish == true && b' != ''",
      [notAllowed("'a"), notAllowed("b' != ''")],
    ],
    [
      "a negated bracket with a space",
      "inputs.publish == true",
      "! (github.ref && inputs.publish == true && github.sha)",
      [notAllowed("! (github.ref"), notAllowed("github.sha)")],
    ],
    [
      "a bracket not at the start of its part",
      "inputs.publish == true",
      "false == (github.ref && inputs.publish == true && github.sha)",
      [notAllowed("false == (github.ref"), notAllowed("github.sha)")],
    ],
    [
      "an appended ${{ }}, which makes the whole if a non-empty string",
      "needs.plan.result == 'success'\"",
      "needs.plan.result == 'success' && ${{ github.repository }}\"",
      [notAllowed("${{ github.repository }}")],
    ],
    [
      "a part twice",
      "inputs.publish == true",
      "inputs.publish == true && inputs.publish == true",
      ['the job condition repeats the part "inputs.publish == true"'],
    ],
  ];
  const actual = cases.map(([label, from, to]) => [
    label,
    withPins(mutated((j) => j.replace(from, to))),
  ]);
  expect(actual).toEqual(
    cases.map(([label, , , expected]) => [label, expected]),
  );
  // The plain workflow-only edit (pins NOT updated) is refused by the exact
  // pin too: the conjunct message is among the problems.
  refused(
    mutated((j) => j.replace("inputs.publish == true && ", "")),
    "as one && conjunct",
    "the conjunct removed, workflow only",
  );
  // Positive control: the real workflow carries the conjunct and no ||.
  const doc = load(releaseText) as { jobs: { publish: { if?: string } } };
  expect(doc.jobs.publish.if).toContain("inputs.publish == true");
  expect(doc.jobs.publish.if).not.toContain("||");
});

test("OTSK-630 red: runs-on must be exactly ubuntu-latest", () => {
  refused(
    mutated((j) =>
      j.replace("runs-on: ubuntu-latest", "runs-on: ubuntu-24.04"),
    ),
    "runs-on",
    "ubuntu-24.04",
  );
  refused(
    mutated((j) => j.replace("runs-on: ubuntu-latest", "runs-on: self-hosted")),
    "runs-on",
    "self-hosted",
  );
});

test("OTSK-630 red: the job key set is exact (container, services, outputs, env)", () => {
  for (const [key, body] of [
    ["container", "    container: node:24\n"],
    ["services", "    services:\n      x:\n        image: y\n"],
    ["outputs", "    outputs:\n      a: b\n"],
    ["env", "    env:\n      A: b\n"],
    ["defaults", "    defaults:\n      run:\n        shell: bash\n"],
  ] as const)
    refused(
      mutated((j) => j.replace("    steps:\n", `${body}    steps:\n`)),
      "key set",
      key,
    );
});

test("OTSK-630 red: the step key set is exact", () => {
  refused(
    mutated((j) =>
      j.replace(
        "      - name: Pin npm and prove npm stage is present (G2)\n",
        "      - name: Pin npm and prove npm stage is present (G2)\n        shell: bash\n",
      ),
    ),
    "shell",
    "shell on a step",
  );
  refused(
    mutated((j) =>
      j.replace(
        "      - name: Pin npm and prove npm stage is present (G2)\n",
        "      - name: Pin npm and prove npm stage is present (G2)\n        id: pin\n",
      ),
    ),
    "id",
    "id on a step",
  );
});

// --- AC2: no checkout, no repository code ---------------------------------

test("OTSK-630 red: a checkout step is refused", () => {
  refused(
    mutated((j) =>
      j.replace(
        "    steps:\n",
        "    steps:\n      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n        with:\n          persist-credentials: false\n",
      ),
    ),
    "is a checkout",
    "checkout",
  );
});

test("OTSK-630 red: a run step that invokes node, bun, a script path or a repository file is refused", () => {
  for (const [line, label] of [
    ["node scripts/qualification/stage-decision.mjs x", "node + script"],
    ["bun run scripts/x.ts", "the bun interpreter"],
    ["bash ./scripts/run.sh", "script path"],
    ["source ./env.sh", "source"],
  ] as const) {
    refused(
      mutated((j) =>
        j.replace(
          "          /usr/bin/unzip -q",
          `          ${line}\n          /usr/bin/unzip -q`,
        ),
      ),
      /repository or interpreter code|byte-identical/,
      label,
    );
  }
});

test("OTSK-630 red: npm runs only as the guarded `npm stage ...` with both registry pins", () => {
  refused(
    mutated((j) =>
      j.replace("          npmc stage publish", "          npm stage publish"),
    ),
    "bare npm",
    "bare npm",
  );
  refused(
    mutated((j) =>
      j.replace(
        "--tag release-candidate --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n",
        "--tag release-candidate --registry=https://registry.npmjs.org/\n",
      ),
    ),
    "both registry pins",
    "a missing scope registry",
  );
  // OTSK-630: npmc's subcommands are a closed allowlist; a verb outside it is
  // refused even though `npmc` itself is the guarded entry point.
  refused(
    mutated((j) =>
      j.replace(
        '            npmc stage publish "${file}"',
        '            npmc exec -- npm run x\n            npmc stage publish "${file}"',
      ),
    ),
    "closed allowlist",
    "npmc exec",
  );
});

// --- AC3: uses ------------------------------------------------------------

test("OTSK-630 red: `uses:` must be an exact SHA with exact `with` JSON", () => {
  refused(
    mutated((j) =>
      j.replace(/actions\/setup-node@[0-9a-f]{40}/, "actions/setup-node@v6"),
    ),
    "40-hex SHA",
    "a tag instead of a SHA",
  );
  refused(
    mutated((j) =>
      j.replace(
        /actions\/setup-node@[0-9a-f]{40}/,
        `actions/setup-node@${"a".repeat(40)}`,
      ),
    ),
    "not exactly actions/setup-node@",
    "a different SHA",
  );
  refused(
    mutated((j) => j.replace("node-version: 24", "node-version: 22")),
    "with",
    "a different with value",
  );
  refused(
    mutated((j) =>
      j.replace(
        "          path: bundle-zip\n",
        "          path: bundle-zip\n          extra: 1\n",
      ),
    ),
    "with",
    "an extra with key",
  );
});

test("OTSK-630 red: download-artifact takes the artifact by id, never by name", () => {
  refused(
    mutated((j) =>
      j.replace(
        "          artifact-ids: ${{ needs.gate.outputs.bundle_artifact_id }}\n",
        "          name: quest-candidate-bundle\n",
      ),
    ),
    /by name|by id/,
    "download by name",
  );
});

test("OTSK-630 red: no env on a `uses:` step, and no working-directory anywhere", () => {
  refused(
    mutated((j) =>
      j.replace(
        "          registry-url: https://registry.npmjs.org\n",
        "          registry-url: https://registry.npmjs.org\n        env:\n          NODE_OPTIONS: --require x\n",
      ),
    ),
    "uses step is exactly",
    "env on setup-node",
  );
  refused(
    mutated((j) =>
      j.replace(
        "      - name: Pin npm and prove npm stage is present (G2)\n",
        "      - name: Pin npm and prove npm stage is present (G2)\n        working-directory: candidate\n",
      ),
    ),
    "working-directory",
    "working-directory",
  );
});

// --- AC4: env keys and refused words --------------------------------------

test("OTSK-630 red: env keys and values are exact", () => {
  refused(
    mutated((j) =>
      j.replace(
        "          STAGE_PLAN: ${{ needs.plan.outputs.stage_plan }}\n",
        "          STAGE_PLAN: ${{ needs.plan.outputs.stage_plan }}\n          EXTRA: 1\n",
      ),
    ),
    "env",
    "an extra env key",
  );
  refused(
    mutated((j) =>
      j.replace(
        "          STAGE_PLAN: ${{ needs.plan.outputs.stage_plan }}\n",
        "          STAGE_PLAN: ${{ needs.other.outputs.stage_plan }}\n",
      ),
    ),
    /env|not an allowed input|does not declare/,
    "a changed env value",
  );
});

test("OTSK-630 red: BASH_ENV, ENV, NODE_OPTIONS, GITHUB_ENV and GITHUB_PATH are refused in the text", () => {
  for (const word of [
    "BASH_ENV",
    "ENV",
    "NODE_OPTIONS",
    "GITHUB_ENV",
    "GITHUB_PATH",
  ])
    refused(
      mutated((j) =>
        j.replace(
          "          /usr/bin/unzip -q",
          `          export ${word}=x\n          /usr/bin/unzip -q`,
        ),
      ),
      word,
      word,
    );
  // Quoting must not hide the name: the scanner also checks the quote-stripped
  // text, so a split word is still refused.
  refused(
    mutated((j) =>
      j.replace(
        "          /usr/bin/unzip -q",
        '          export BASH_"ENV"=x\n          /usr/bin/unzip -q',
      ),
    ),
    "BASH_ENV",
    "a split BASH_ENV",
  );
  // In an env: key too.
  refused(
    mutated((j) =>
      j.replace(
        "          BUNDLE_DIGEST: ${{ needs.gate.outputs.bundle_digest }}\n",
        "          BUNDLE_DIGEST: ${{ needs.gate.outputs.bundle_digest }}\n          NODE_OPTIONS: --require x\n",
      ),
    ),
    /NODE_OPTIONS|env/,
    "NODE_OPTIONS as env key",
  );
});

// --- AC6: byte pins, duplicate/merge keys, id-token, needs, inputs --------

test("OTSK-630 red: run text is byte-pinned", () => {
  refused(
    mutated((j) => j.replace('echo "pinned npm', 'echo "pinned  npm')),
    "byte-identical",
    "a one-character edit",
  );
});

test("OTSK-630 red: duplicate keys, merge keys, anchors and tags are refused", () => {
  refused(
    mutated((j) =>
      j.replace(
        "    runs-on: ubuntu-latest\n",
        "    runs-on: ubuntu-latest\n    runs-on: ubuntu-24.04\n",
      ),
    ),
    "duplicate",
    "duplicate key",
  );
  refused(
    mutated((j) =>
      j.replace(
        "    environment: npm-release\n",
        "    environment: npm-release\n    <<: {env: {A: b}}\n",
      ),
    ),
    /merge key|key set/,
    "merge key",
  );
  refused(
    mutated((j) =>
      j.replace(
        "    runs-on: ubuntu-latest\n",
        "    runs-on: &r ubuntu-latest\n",
      ),
    ),
    "anchor",
    "anchor",
  );
  refused(
    mutated((j) =>
      j.replace(
        "    runs-on: ubuntu-latest\n",
        "    runs-on: !!str ubuntu-latest\n",
      ),
    ),
    "tag",
    "tag",
  );
});

test("OTSK-630 red: id-token: write sits only on the credential job", () => {
  refused(
    releaseText.replace(
      /(  plan:[\s\S]*?permissions:\n {6}contents: read\n)/,
      "$1      id-token: write\n",
    ),
    "id-token",
    "id-token on plan",
  );
  refused(
    releaseText.replace(
      /(  preflight:[\s\S]*?runs-on: ubuntu-24.04\n)/,
      "$1    environment: npm-release\n",
    ),
    "names an environment",
    "environment on preflight",
  );
  refused(
    releaseText.replace(
      "        run: node scripts/check-breaking-bump.mjs --pair",
      "        run: echo ${{ secrets.NPM_STAGE_TOKEN }}",
    ),
    "NPM_STAGE_TOKEN",
    "the token read in another job",
  );
});

// --- OTSK-680 / DEC-317 (a39) RULING 7: the attest job exception -----------

/** The attest job's text, from `  attest:` to the next two-space key. */
const attestBlock = (text: string): string => {
  const start = text.indexOf("\n  attest:\n") + 1;
  expect(start, "release.yml has an attest job").toBeGreaterThan(0);
  const rest = text.slice(start);
  const next = /\n {2}[a-z][a-z-]*:\n/.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
};

/** The workflow with one edit applied inside the attest job only. */
const mutatedAttest = (edit: (job: string) => string): string => {
  const job = attestBlock(releaseText);
  const edited = edit(job);
  expect(edited, "the mutation changed nothing").not.toBe(job);
  return releaseText.replace(job, edited);
};

test("OTSK-680 green: the real release.yml attest job is exactly the pinned attest job", () => {
  const doc = load(releaseText) as {
    jobs: Record<string, Record<string, unknown>>;
  };
  expect(doc.jobs.attest).toBeDefined();
  expect(attestJobProblems(doc.jobs.attest)).toEqual([]);
  expect(credentialJobProblems(releaseText)).toEqual([]);
  // Positive controls: the job it accepted really holds the scopes the ruling
  // grants it, and the pinned constant matches the parsed file.
  expect(doc.jobs.attest.permissions).toEqual({
    contents: "read",
    "id-token": "write",
    attestations: "write",
  });
  expect(JSON.stringify(doc.jobs.attest.permissions)).toBe(
    JSON.stringify(ATTEST_JOB.permissions),
  );
  expect(attestBlock(releaseText)).toContain("attest-build-provenance@");
});

test("OTSK-680 red: a checkout step or a run step added to the attest job goes red", () => {
  // A checkout step inserted into the attest job: refused as a checkout.
  refused(
    mutatedAttest((j) =>
      j.replace(
        "    steps:\n",
        "    steps:\n      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n",
      ),
    ),
    "is a checkout",
    "a checkout step in the attest job",
  );
  // A run step inserted: refused as a run step.
  refused(
    mutatedAttest((j) =>
      j.replace(
        "    steps:\n",
        "    steps:\n      - name: run repository code\n        run: echo hi\n",
      ),
    ),
    "is a run step",
    "a run step in the attest job",
  );
  // A run step replacing the pinned attest step: refused too.
  refused(
    mutatedAttest((j) =>
      j.replace(
        /      - id: attest\n        uses: actions\/attest-build-provenance@[0-9a-f]+ # v4\.2\.2\n        with:\n          subject-path: candidate\/tarballs\/\*\.tgz\n/,
        "      - name: attest with a script\n        run: node scripts/attest.mjs\n",
      ),
    ),
    "is a run step",
    "a run step replacing the attest step",
  );
  // The pinned job is accepted, so the three reds are not a broken fixture.
  expect(
    attestJobProblems(
      (load(releaseText) as { jobs: Record<string, unknown> }).jobs.attest,
    ),
  ).toEqual([]);
});

test("OTSK-680 red: the attest job's permissions, output and steps are pinned", () => {
  refused(
    mutatedAttest((j) => j.replace("      attestations: write\n", "")),
    "attest permissions are",
    "attestations: write dropped",
  );
  refused(
    mutatedAttest((j) => j.replace("      id-token: write\n", "")),
    "attest permissions are",
    "id-token dropped from attest",
  );
  refused(
    mutatedAttest((j) =>
      j.replace(
        "      attestation_id: ${{ steps.attest.outputs.attestation-id }}\n",
        "      attestation_id: ${{ steps.other.outputs.attestation-id }}\n",
      ),
    ),
    "attest outputs are",
    "the attestation output rewired",
  );
  refused(
    mutatedAttest((j) =>
      j.replace(
        "          artifact-ids: ${{ needs.pack.outputs.candidate_tarballs_id }}\n",
        "          name: candidate-tarballs\n",
      ),
    ),
    "takes the artifact by name",
    "the attest download switched to a name",
  );
  refused(
    mutatedAttest((j) =>
      j.replace(
        "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
        "actions/attest-build-provenance@main",
      ),
    ),
    "not pinned to a 40-hex SHA",
    "the attest action unpinned",
  );
  refused(
    mutatedAttest((j) =>
      j.replace(
        "          subject-path: candidate/tarballs/*.tgz\n",
        "          subject-path: candidate/tarballs/*.tgz\n        env:\n          X: y\n",
      ),
    ),
    "attest step 2",
    "env on the attest step",
  );
  // The attest job reads `needs.pack.outputs.candidate_tarballs_id`; dropping
  // that output from pack leaves the expression silently empty and refuses.
  refused(
    releaseText.replace(
      "      candidate_tarballs_id: ${{ steps.upload_tarballs.outputs.artifact-id }}\n",
      "",
    ),
    "does not declare",
    "the pack output the attest job reads, removed",
  );
});

test("OTSK-680 red: id-token outside publish and the pinned attest job is still refused", () => {
  // attest-receipt is secret-free; granting it id-token is refused.
  refused(
    releaseText.replace(
      /(  attest-receipt:[\s\S]*?permissions:\n {6}contents: read\n)/,
      "$1      id-token: write\n",
    ),
    "id-token",
    "id-token on attest-receipt",
  );
  // The allowlist is the job KEY: a renamed attest job loses the exception and
  // the workflow no longer carries the pinned attest job.
  refused(
    releaseText.replace("\n  attest:\n", "\n  attest-renamed:\n"),
    "attest",
    "a renamed attest job",
  );
});

test("OTSK-680 red: attestations: write is refused on any job but the pinned attest job (N3)", () => {
  // attest-receipt is secret-free; granting it attestations is refused.
  refused(
    releaseText.replace(
      /(  attest-receipt:[\s\S]*?permissions:\n {6}contents: read\n)/,
      "$1      attestations: write\n",
    ),
    "sets attestations",
    "attestations: write on attest-receipt",
  );
  // A workflow-level grant would reach jobs that set no permissions of their
  // own; refused as for id-token.
  refused(
    releaseText.replace(
      "permissions:\n  contents: read\n",
      "permissions:\n  contents: read\n  attestations: write\n",
    ),
    "attestations is set at workflow level",
    "attestations: write at the workflow level",
  );
  // Positive control: the pinned attest job really does hold the scope the
  // refusal guards, so the two reds are not refusing a scope nothing sets.
  const doc = load(releaseText) as {
    jobs: Record<string, { permissions?: Record<string, unknown> }>;
  };
  expect(doc.jobs.attest?.permissions).toMatchObject({
    attestations: "write",
  });
});

test("OTSK-630 red: the scalar `permissions` spelling, workflow defaults/env, the preflight environment name and the dispatch default are all refused", () => {
  // `write-all` is a scalar spelling that grants every scope, id-token
  // included; the object-only checks used to skip it entirely.
  refused(
    releaseText.replace(
      "permissions:\n  contents: read\n",
      "permissions: write-all\n",
    ),
    "workflow-level permissions",
    "write-all at the workflow level",
  );
  refused(
    // OTSK-665: the stage-candidate job also has a contents/actions read
    // block (with attestations: read); scope the mutation to the gate job so
    // the first matching permissions block is the gate's.
    releaseText.replace(
      /(  gate:[\s\S]*?)    permissions:\n      contents: read\n      actions: read\n/,
      "$1    permissions: write-all\n",
    ),
    "job gate sets permissions",
    "write-all on the gate",
  );
  // Workflow-level keys apply to the credential job unseen by the pin.
  refused(
    releaseText.replace(
      "jobs:\n",
      "defaults:\n  run:\n    working-directory: /tmp\njobs:\n",
    ),
    "workflow-level defaults",
    "a workflow-level working-directory",
  );
  refused(
    releaseText.replace(
      "permissions:\n  contents: read\n",
      "env:\n  NODE_OPTIONS: --require /tmp/x.js\npermissions:\n  contents: read\n",
    ),
    "workflow-level env",
    "a workflow-level env",
  );
  // The preflight must read the environment the credential job deploys to.
  refused(
    releaseText.replaceAll("environments/npm-release", "environments/other"),
    "preflight reads the environments",
    "the preflight pinned to another environment",
  );
  // A dispatch default of true would run the real stage path on a plain run.
  refused(
    releaseText.replace("        default: false\n", "        default: true\n"),
    "defaulting to false",
    "an input that defaults to a real stage",
  );
});

test("OTSK-630 red: `needs` is exact and inputs arrive only through declared needs outputs", () => {
  refused(
    mutated((j) =>
      j.replace("needs: [gate, preflight, plan]", "needs: [gate, plan]"),
    ),
    "needs is",
    "preflight dropped from needs",
  );
  refused(
    mutated((j) =>
      j.replace(
        "STAGE_PLAN: ${{ needs.plan.outputs.stage_plan }}",
        "STAGE_PLAN: ${{ github.event.inputs.plan }}",
      ),
    ),
    /not an allowed input|env/,
    "an arbitrary expression",
  );
  refused(
    releaseText.replace(
      "      stage_plan: ${{ steps.plan.outputs.stage_plan }}\n",
      "      other: ${{ steps.plan.outputs.stage_plan }}\n",
    ),
    "does not declare",
    "reading an undeclared plan output",
  );
});

// --- AC7: the preflight pins the exact policy set -------------------------

test("OTSK-630: the preflight is a secret-free job that feeds the credential job", () => {
  const doc = load(releaseText) as {
    jobs: Record<string, Record<string, unknown>>;
  };
  expect(doc.jobs.publish?.needs).toEqual(["gate", "preflight", "plan"]);
  expect(doc.jobs.preflight?.environment).toBeUndefined();
  expect(JSON.stringify(doc.jobs.preflight)).toContain("--policies");
  expect(JSON.stringify(doc.jobs.preflight)).not.toContain("NPM_STAGE_TOKEN");
  refused(
    releaseText.replace(
      'environment-policy.mjs "$policy" --policies "$policies"',
      'environment-policy.mjs "$policy"',
    ),
    "byte-identical",
    "the exact-policy check dropped",
  );
});

test("OTSK-747 red: the jobs before publish may not set continue-on-error", () => {
  expect(credentialJobProblems(releaseText)).toEqual([]);
  for (const [anchor, added, expected] of [
    ["\n  gate:\n", "    continue-on-error: true\n", "the gate job sets"],
    [
      "\n  stage-candidate:\n",
      "    continue-on-error: true\n",
      "the stage-candidate job sets",
    ],
    [
      "      - name: Gate on the receipt\n",
      "        continue-on-error: true\n",
      "gate step 8 (Gate on the receipt) sets",
    ],
    [
      "      - name: Verify the stored candidate against its receipt\n",
      "        continue-on-error: true\n",
      "stage-candidate step 7 (Verify the stored candidate against its receipt) sets",
    ],
    ["\n  plan:\n", "    continue-on-error: true\n", "the plan job sets"],
    [
      "      - name: Compute the stage plan\n",
      "        continue-on-error: false\n",
      "plan step 4 (Compute the stage plan) sets",
    ],
    [
      "      - name: Check the planned tarballs\n",
      "        continue-on-error: true\n",
      "plan step 5 (Check the planned tarballs) sets",
    ],
  ] as const) {
    expect(releaseText.split(anchor)).toHaveLength(2);
    const edited = releaseText.replace(anchor, anchor + added);
    expect(credentialJobProblems(edited)).toEqual([
      `${expected} continue-on-error`,
    ]);
  }
});

test("OTSK-630 red: the preflight job is pinned structurally", () => {
  // B3: `|| true`, `continue-on-error` and `if: false` all passed the old
  // substring checks. Each element is pinned now; each red changes one.
  const preflightJob = (text: string): string => {
    const start = text.indexOf("\n  preflight:\n") + 1;
    const rest = text.slice(start);
    const next = /\n {2}[a-z][a-z-]*:\n/.exec(rest.slice(1));
    return next ? rest.slice(0, next.index + 1) : rest;
  };
  const edited = (edit: (job: string) => string): string => {
    const job = preflightJob(releaseText);
    const changed = edit(job);
    expect(changed, "the mutation changed nothing").not.toBe(job);
    return releaseText.replace(job, changed);
  };
  const red = (edit: (job: string) => string, needle: string, why: string) => {
    const problems = credentialJobProblems(edited(edit));
    expect(problems.length, `${why}: nothing refused`).toBeGreaterThan(0);
    expect(
      problems.some((p: string) => p.includes(needle)),
      `${why}: ${JSON.stringify(problems)}`,
    ).toBe(true);
  };
  const replaced =
    (from: string, to: string) =>
    (job: string): string =>
      job.replace(from, to);
  const inserted =
    (where: string, text: string) =>
    (job: string): string =>
      job.replace(where, `${where}${text}`);

  const run = "          set -euo pipefail\n";
  const setupNode =
    "actions/setup-node@2028fbc5c25fe9cf00d9f06a71cc4710d4507903";
  expect(JSON.stringify(PREFLIGHT_JOB.steps)).toContain("Preflight --");
  red(
    inserted("    runs-on: ubuntu-24.04\n", "    timeout-minutes: 10\n"),
    "key set",
    "a job-level timeout",
  );
  red(
    replaced("runs-on: ubuntu-24.04", "runs-on: ubuntu-latest"),
    "preflight runs-on",
    "another runner",
  );
  red(
    replaced("needs: gate", "needs: plan"),
    "preflight needs",
    "another need",
  );
  red(
    replaced("startsWith(github.ref, 'refs/tags/v')", "false"),
    "preflight's job condition",
    "a disabled preflight",
  );
  red(
    replaced("      contents: read\n", "      actions: read\n"),
    "preflight permissions",
    "other permissions",
  );
  red(
    replaced(setupNode, "actions/setup-node@main"),
    "40-hex SHA",
    "an unpinned action",
  );
  red(
    replaced("node-version: 24", "node-version: 24.24.0"),
    "has with",
    "another node version",
  );
  red(
    replaced(run, "          set -euxo pipefail\n"),
    "byte-identical",
    "an edited run text",
  );
  red(
    replaced(run, "          set -euo pipefail || true\n"),
    "byte-identical",
    "a `|| true` shell body",
  );
  red(
    replaced(
      "        run: |\n",
      "        continue-on-error: true\n        run: |\n",
    ),
    "continue-on-error",
    "continue-on-error",
  );
  red(
    replaced(
      "        run: |\n",
      "        timeout-minutes: 5\n        run: |\n",
    ),
    "timeout-minutes",
    "a step timeout",
  );
  red(
    replaced(
      "        run: |\n",
      "        if: ${{ always() }}\n        run: |\n",
    ),
    "sets if",
    "a step if",
  );
});

test("OTSK-630 red: the trigger is exactly workflow_dispatch", () => {
  refused(
    releaseText.replace(
      "on:\n  workflow_dispatch:\n",
      "on:\n  push:\n  workflow_dispatch:\n",
    ),
    'not exactly ["workflow_dispatch"]',
    "an added push trigger",
  );
  refused(
    releaseText.replace(
      "  workflow_dispatch:\n    inputs:\n",
      "  workflow_dispatch:\n    branches: [main]\n    inputs:\n",
    ),
    'not exactly ["inputs"]',
    "a key beside inputs",
  );
  refused(
    releaseText.replace(
      "        required: true\n",
      "        required: true\n      other:\n        type: string\n",
    ),
    'not exactly ["candidate_run_id","publish","rc"]',
    "a second input",
  );
});

test("OTSK-630 red: the node script pin is isolated from the run pin", () => {
  // N2: recompute every run pin, so the ONLY difference left is the node
  // script. Without this, the byte-identical pin fires first and the
  // node-script rule is never reached.
  const pinsFor = (text: string) => {
    const doc = load(text) as {
      jobs: { publish: { steps: { run?: string }[] } };
    };
    const runs = doc.jobs.publish.steps
      .filter((s) => typeof s.run === "string")
      .map((s) => s.run as string);
    let next = 0;
    const steps = CREDENTIAL_JOB.steps.map((step) => {
      if ((step as { runSha256?: string }).runSha256 === undefined) return step;
      next += 1;
      return {
        ...step,
        runSha256: createHash("sha256")
          .update(runs[next - 1])
          .digest("hex"),
      };
    });
    return { ...CREDENTIAL_JOB, steps };
  };
  const edited = mutated((j) =>
    j.replace("process.exit(1);", "process.exit(2);"),
  );
  const problems = credentialJobProblems(edited, { pins: pinsFor(edited) });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("node script");
  // The bare, unquoted spelling must be refused as well.
  const unquoted = mutated((j) =>
    j.replace(
      '  echo "::endgroup::"',
      `  $node_bin -e 'require("child_process")'\n            echo "::endgroup::"`,
    ),
  );
  const bare = credentialJobProblems(unquoted, { pins: pinsFor(unquoted) });
  expect(
    bare.some((p) => p.includes("outside the guarded call")),
    JSON.stringify(bare),
  ).toBe(true);
  // Finding 7: the lexical npm-root spelling is NOT whitelisted. A body whose
  // node -e argv names `$bin/../lib/node_modules/npm` uses npm_bin outside the
  // guarded call, so the scanner refuses exactly the form the fix removed.
  const lexicalRoot = mutated((j) =>
    j.replace(
      '"${npmroot}" "${abs_file}"',
      '"${npm_bin%/bin/npm}/lib/node_modules/npm" "${abs_file}"',
    ),
  );
  const lexicalProblems = credentialJobProblems(lexicalRoot, {
    pins: pinsFor(lexicalRoot),
  });
  expect(
    lexicalProblems.some((p) => p.includes("outside the guarded call")),
    JSON.stringify(lexicalProblems),
  ).toBe(true);
  // And the root may not be reassigned outside the runtime guard at all.
  const reassigned = mutated((j) =>
    j.replace(
      '  echo "::endgroup::"',
      '  npmroot=/tmp/elsewhere\n            echo "::endgroup::"',
    ),
  );
  const reassignedProblems = credentialJobProblems(reassigned, {
    pins: pinsFor(reassigned),
  });
  expect(
    reassignedProblems.some((p) =>
      p.includes("assigns npmroot outside the runtime guard"),
    ),
    JSON.stringify(reassignedProblems),
  ).toBe(true);
});

test("OTSK-630: the deployment policy set must be exactly {tag v*}", () => {
  const one = (name: string, type: string) => ({
    total_count: 1,
    branch_policies: [{ id: 1, name, type }],
  });
  // Green.
  expect(deploymentPoliciesProblems(one("v*", "tag"))).toEqual([]);
  expect(EXPECTED_DEPLOYMENT_POLICIES).toEqual([{ name: "v*", type: "tag" }]);
  // Red: `*`, an added branch, a branch-type v*, an empty list, and shapes.
  expect(deploymentPoliciesProblems(one("*", "tag"))).toHaveLength(1);
  expect(
    deploymentPoliciesProblems({
      total_count: 2,
      branch_policies: [
        { name: "v*", type: "tag" },
        { name: "main", type: "branch" },
      ],
    }),
  ).toHaveLength(1);
  expect(deploymentPoliciesProblems(one("v*", "branch"))).toHaveLength(1);
  expect(
    deploymentPoliciesProblems({ total_count: 0, branch_policies: [] }),
  ).toHaveLength(1);
  expect(deploymentPoliciesProblems(null)).toHaveLength(1);
  expect(deploymentPoliciesProblems({})).toHaveLength(1);
  // A total_count that disagrees with the list is not the pinned set.
  expect(
    deploymentPoliciesProblems({
      total_count: 5,
      branch_policies: [{ name: "v*", type: "tag" }],
    }),
  ).toHaveLength(1);
});

// --- AC8: the repository-script work moved out ----------------------------

test("OTSK-630: the credential job names no repository script and no checkout", () => {
  const block = publishBlock(releaseText);
  for (const gone of [
    "environment-policy",
    "require-artifact-binding",
    "stage-decision",
    "package-metadata",
    "staging-context",
    "upload-artifact",
    "actions/checkout",
  ])
    expect(block, gone).not.toContain(gone);
  const doc = load(releaseText) as {
    jobs: Record<string, { steps?: { run?: string; uses?: string }[] }>;
  };
  const record = JSON.stringify(doc.jobs.record);
  expect(record).toContain("upload-artifact");
  expect(record).toContain("staging-context.json");
  expect(record).toContain("retention-days");
});

// --- AC5: the runtime guard, executed -------------------------------------

interface Runtime {
  dir: string;
  cwd: string;
  env: Record<string, string>;
  npmLog: string;
}

const USERCONFIG = [
  "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}",
  "registry=https://registry.npmjs.org/",
  "always-auth=false",
].join("\n");

/**
 * npm 12.2.3's own package tree: fetched once per process with `npm pack`, checked
 * against the SAME sha512 pin release.yml verifies before it installs it, and
 * extracted with the system tar. Fleet finding 3: the host npm is 10.x/11.x, so
 * running the pinned pacote/node-tar script against the HOST tree would make the
 * parser divergences a property of the machine rather than of the pinned bytes.
 * Each runtime gets a COPY of this tree; nothing is symlinked.
 */
let npmTree: string | null = null;
/** The isolated cache for the one host `npm pack`; never the developer's ~/.npm. */
let npmPackCache: string | null = null;

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

function npmTwelveTree(): string {
  if (npmTree !== null) return npmTree;
  const root = mkdtempSync(join(tmpdir(), "otsk630-npm-"));
  // Fleet finding 9: a host npm with the default cache writes ~/.npm/_logs and
  // _cacache on every run, so this spawn gets a cache of its own.
  npmPackCache = mkdtempSync(join(tmpdir(), "otsk630-npm-cache-"));
  const packed = spawnSync(
    "npm",
    [
      "pack",
      "npm@12.2.3",
      "--pack-destination",
      root,
      "--registry=https://registry.npmjs.org/",
      "--@opum-ai:registry=https://registry.npmjs.org/",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        npm_config_cache: npmPackCache,
        npm_config_update_notifier: "false",
      },
    },
  );
  if (packed.status !== 0)
    throw new Error(
      `could not fetch npm-12.2.3.tgz (${String(packed.stderr || packed.stdout).trim()}); the credential job pins that exact tarball, so this test refuses to fall back to the host npm`,
    );
  const tarball = join(root, "npm-12.2.3.tgz");
  const integrity = `sha512-${createHash("sha512")
    .update(readFileSync(tarball))
    .digest("base64")}`;
  if (integrity !== NPM_INTEGRITY_PIN)
    throw new Error(
      `${tarball} has integrity ${integrity}, not the workflow's pinned ${NPM_INTEGRITY_PIN}; refusing`,
    );
  const untarred = spawnSync("/usr/bin/tar", ["-xzf", tarball, "-C", root], {
    encoding: "utf8",
  });
  if (untarred.status !== 0)
    throw new Error(
      `could not extract ${tarball} with /usr/bin/tar (${String(untarred.stderr).trim()})`,
    );
  const tree = join(root, "package");
  // Shared and read-only: every runtime copies it and no test may write it.
  for (const file of filesUnder(tree)) chmodSync(file, 0o444);
  npmTree = tree;
  return tree;
}

afterAll(() => {
  if (npmTree !== null)
    rmSync(dirname(npmTree), { recursive: true, force: true });
  if (npmPackCache !== null)
    rmSync(npmPackCache, { recursive: true, force: true });
});

/** A stand-in for the runner: a toolcache, stub npm/node, setup-node's file. */
function runtime(): Runtime {
  // N5: realpath, because macOS tmpdir is /var -> /private/var and the guard
  // derives npmroot with readlink -f.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "otsk630-")));
  const bin = join(dir, "tc", "node", "24.24.0", "x64", "bin");
  mkdirSync(bin, { recursive: true });
  const npmLog = join(dir, "npm.log");
  // COPY, never link: the 2026-12-10 overwrite came from a fixture that
  // symlinked a host module directory into a writable temp tree. This is a real
  // copy of the integrity-pinned npm 12.2.3 package, so a bug that writes into
  // it cannot reach a host installation.
  const npmModules = join(
    dir,
    "tc",
    "node",
    "24.24.0",
    "x64",
    "lib",
    "node_modules",
  );
  const npmroot = join(npmModules, "npm");
  mkdirSync(npmModules, { recursive: true });
  cpSync(npmTwelveTree(), npmroot, { recursive: true });
  // The stub npm lives WHERE A REAL GLOBAL INSTALL PUTS IT, npmroot/bin/npm-cli.js,
  // and bin/npm is the usual relative symlink to it. That way the proof's
  // entry-point equality is exercised against the real layout while every npm
  // call is intercepted. `pack` copies the fixture tarball built below.
  const npmStub = `#!/bin/sh\nprintf 'ARGV %s\\n' "$*" >> '${npmLog}'\nenv | sort | sed 's/^/ENV /' >> '${npmLog}'\nif [ "$1" = "stage" ] && [ "$2" = "list" ]; then cat '${join(dir, "stage-list.json")}' || exit 1; fi\nif [ "$1" = "--version" ]; then echo 12.2.3; fi\nif [ "$1" = "pack" ]; then while [ $# -gt 0 ]; do if [ "$1" = "--pack-destination" ]; then cp '${join(dir, FIXTURE_TARBALL)}' "$2/${FIXTURE_TARBALL}"; fi; shift; done; exit 0; fi\nif [ "$1" = "prefix" ]; then if [ -f '${join(dir, "prefix-override")}' ]; then cat '${join(dir, "prefix-override")}'; else pwd -P; fi; fi\nexit 0\n`;
  createFile(join(npmroot, "bin", "npm-cli.js"), npmStub);
  chmodSync(join(npmroot, "bin", "npm-cli.js"), 0o755);
  symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(bin, "npm"));
  // The stub node answers --version and otherwise runs the machine's real node,
  // so the pinned pacote/tar script runs for real against the pinned npm 12.2.3
  // library copy this runtime owns.
  writeFileSync(
    join(bin, "node"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v24.0.0; exit 0; fi\nexec '${realNode}' "$@"\n`,
    { flag: "wx" },
  );
  chmodSync(join(bin, "node"), 0o755);
  // npm's global install adds exactly node_modules/.bin: nine relative symlinks
  // (measured by opum-core with npm 10.9.8/10.9.9 in an isolated prefix). The
  // fixture models that ONE difference so the bounded proof passes; the
  // executed real-install test proves the same text against a real install.
  const binDir = join(npmroot, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  for (const name of [
    "arborist",
    "cssesc",
    "installed-package-contents",
    "node-gyp",
    "node-which",
    "nopt",
    "pacote",
    "qrcode-terminal",
    "semver",
  ])
    symlinkSync("../pacote/package.json", join(binDir, name));
  // B1: the fixture tarball is the ONLY tree the proof may re-derive. It is
  // packed FROM this stub tree minus the bounded .bin directory, so every
  // green below is a real extract-and-diff, never a comparison of the stub
  // with itself; the real-install test repeats it against real bytes.
  const fixtureTarball = join(dir, FIXTURE_TARBALL);
  const stageTree = join(dir, "fixture-package");
  cpSync(npmroot, join(stageTree, "package"), { recursive: true });
  rmSync(join(stageTree, "package", "node_modules", ".bin"), {
    recursive: true,
    force: true,
  });
  const packedFixture = spawnSync(
    "/usr/bin/tar",
    ["-czf", fixtureTarball, "-C", stageTree, "package"],
    { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  if (packedFixture.status !== 0)
    throw new Error(
      `could not build the fixture tarball (${packedFixture.stderr})`,
    );
  rmSync(stageTree, { recursive: true, force: true });
  writeFileSync(join(dir, "stage-list.json"), "[]", { flag: "wx" });
  const temp = join(dir, "temp");
  const home = join(dir, "home");
  const cwd = join(dir, "work");
  for (const d of [temp, home, cwd]) mkdirSync(d);
  writeFileSync(join(temp, ".npmrc"), USERCONFIG, { flag: "wx" });
  // The pin step has already run on this stand-in runner: the proof holds the
  // tarball and the marker, and NO extracted tree. prove_npm_tree re-derives
  // the tree from that tarball in a fresh mktemp directory every time.
  const proof = join(temp, "npm-proof");
  mkdirSync(proof, { recursive: true });
  cpSync(join(dir, FIXTURE_TARBALL), join(proof, FIXTURE_TARBALL));
  // The marker is an EXTRA fail-closed presence check; the proof re-runs the
  // real checks (hash of its own copy, extraction, diff, .bin bounds, entry
  // point) in every step, so its absence cannot skip them.
  writeFileSync(join(proof, "ready"), "verified\n", { flag: "wx" });
  return {
    dir,
    cwd,
    npmLog,
    env: {
      PATH: `${bin}:/usr/bin:/bin:/sbin:/usr/sbin:/opt/homebrew/bin`,
      HOME: home,
      RUNNER_TEMP: temp,
      NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
      NODE_AUTH_TOKEN: "XXXXX-XXXXX-XXXXX-XXXXX",
      GITHUB_REPOSITORY: "opum-ai/opum-tasks",
      GITHUB_ACTIONS: "true",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret",
    },
  };
}

/** The fixture tarball's name: adapt() substitutes it for npm-12.2.3.tgz. */
const FIXTURE_TARBALL = "npm-fixture.tgz";

const NODE_BINARY_PIN =
  "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";
const NPM_INTEGRITY_PIN =
  "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";

/**
 * B1: the job's text pointed at the stub runner. The toolcache path, the stub
 * node's hash, the fixture tarball's NAME and its sha512 are the fixture-bound
 * values, and the proof's tree is RE-DERIVED from that tarball, so the tarball
 * is substituted exactly as the node hash is.
 *
 * Nothing else is rewritten: every absolute tool path in the workflow exists on
 * both darwin and ubuntu (/usr/bin/shasum, /bin/realpath, /bin/ls, and the rest
 * at /usr/bin), so the proof text runs VERBATIM on either platform.
 */
function adapt(rt: Runtime, text: string): string {
  const nodeSha = createHash("sha256")
    .update(
      readFileSync(join(rt.dir, "tc", "node", "24.24.0", "x64", "bin", "node")),
    )
    .digest("hex");
  expect(text.includes(NODE_BINARY_PIN) || !text.includes("node_sha")).toBe(
    true,
  );
  const fixtureIntegrity = `sha512-${createHash("sha512")
    .update(readFileSync(join(rt.dir, FIXTURE_TARBALL)))
    .digest("base64")}`;
  return text
    .replaceAll("/opt/hostedtoolcache/node/", `${join(rt.dir, "tc", "node")}/`)
    .replaceAll(NODE_BINARY_PIN, nodeSha)
    .replaceAll("npm-12.2.3.tgz", FIXTURE_TARBALL)
    .replaceAll(NPM_INTEGRITY_PIN, fixtureIntegrity);
}

/** The guard text of the pinned job, with the toolcache pointed at the stub. */
function guardText(rt: Runtime, { withoutNameRefusal = false } = {}): string {
  const doc = load(releaseText) as {
    jobs: { publish: { steps: { run?: string }[] } };
  };
  const first = doc.jobs.publish.steps.find((s) => typeof s.run === "string")
    ?.run as string;
  let guard = guardOf(first);
  expect(guard).not.toBe("");
  expect(guard).toContain("/opt/hostedtoolcache/node/");
  guard = adapt(rt, guard);
  if (withoutNameRefusal) {
    const start = guard.indexOf("for name in $(compgen -e); do");
    const done = guard.indexOf("\ndone\n", start) + "\ndone\n".length;
    guard = guard.slice(0, start) + guard.slice(done);
  }
  return guard;
}

function run(
  rt: Runtime,
  script: string,
  extraEnv: Record<string, string> = {},
) {
  const file = join(rt.dir, "script.sh");
  writeFileSync(file, script);
  const result = spawnSync(
    bash,
    ["--noprofile", "--norc", "-eo", "pipefail", file],
    {
      cwd: rt.cwd,
      env: { ...rt.env, ...extraEnv },
      encoding: "utf8",
    },
  );
  return {
    status: result.status,
    out: `${result.stdout}${result.stderr}`,
  };
}

const withRuntime = (body: (rt: Runtime) => void) => {
  const rt = runtime();
  try {
    body(rt);
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
};

test("OTSK-630 green: the runtime guard passes on a clean runner", () => {
  withRuntime((rt) => {
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`);
    expect(result.out).toContain("GUARD_OK");
    expect(result.status).toBe(0);
  });
});

test("OTSK-630 red: the guard refuses a hostile environment before anything runs", () => {
  for (const [name, value] of [
    ["NODE_OPTIONS", "--require /tmp/x.js"],
    ["BASH_ENV", "/tmp/x.sh"],
    ["ENV", "/tmp/x.sh"],
    ["npm_config_registry", "http://evil.example/"],
    ["NPM_CONFIG_GLOBALCONFIG", "/tmp/rc"],
    ["HTTPS_PROXY", "http://evil.example:8080"],
    ["https_proxy", "http://evil.example:8080"],
    ["LD_PRELOAD", "/tmp/x.so"],
    ["LD_LIBRARY_PATH", "/tmp"],
    ["LD_AUDIT", "/tmp/x.so"],
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
    ["SSL_CERT_FILE", "/tmp/ca.pem"],
  ])
    withRuntime((rt) => {
      const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`, {
        [name]: value,
      });
      expect(result.out, name).not.toContain("GUARD_OK");
      expect(result.out, name).toContain(`the environment carries ${name}`);
      expect(result.status, name).toBe(1);
    });
});

test("OTSK-630 red: npm or node resolving outside the toolcache is refused", () => {
  withRuntime((rt) => {
    const evil = join(rt.dir, "evil");
    mkdirSync(evil);
    for (const tool of ["npm", "node"]) {
      writeFileSync(join(evil, tool), "#!/bin/sh\nexit 0\n", { flag: "wx" });
      chmodSync(join(evil, tool), 0o755);
    }
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`, {
      PATH: `${evil}:${rt.env.PATH}`,
    });
    expect(result.out).not.toContain("GUARD_OK");
    expect(result.out).toContain("outside the toolcache");
  });
  withRuntime((rt) => {
    const evil = join(rt.dir, "evil");
    mkdirSync(evil);
    writeFileSync(join(evil, "node"), "#!/bin/sh\nexit 0\n", { flag: "wx" });
    chmodSync(join(evil, "node"), 0o755);
    // npm stays the toolcache one; only node is shadowed.
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`, {
      PATH: `${evil}:${rt.env.PATH}`,
    });
    expect(result.out).not.toContain("GUARD_OK");
    expect(result.out).toContain("node resolves to");
  });
});

test("OTSK-630 red: an .npmrc in the working directory, in HOME, or a global one is refused", () => {
  withRuntime((rt) => {
    writeFileSync(join(rt.cwd, ".npmrc"), "registry=http://evil.example/\n", {
      flag: "wx",
    });
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`);
    expect(result.out).not.toContain("GUARD_OK");
    expect(result.out).toContain("working directory");
  });
  withRuntime((rt) => {
    writeFileSync(join(rt.env.HOME as string, ".npmrc"), "x=y\n", {
      flag: "wx",
    });
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`);
    expect(result.out).toContain("in HOME");
    expect(result.out).not.toContain("GUARD_OK");
  });
  withRuntime((rt) => {
    mkdirSync(join(rt.dir, "tc", "node", "24.24.0", "x64", "etc"), {
      recursive: true,
    });
    writeFileSync(
      join(rt.dir, "tc", "node", "24.24.0", "x64", "etc", "npmrc"),
      "registry=http://evil.example/\n",
    );
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`);
    expect(result.out).toContain("global npmrc");
    expect(result.out).not.toContain("GUARD_OK");
  });
});

test("OTSK-630 red: setup-node's userconfig must be exactly its own file and contents", () => {
  withRuntime((rt) => {
    writeFileSync(
      join(rt.env.RUNNER_TEMP as string, ".npmrc"),
      `${USERCONFIG}\nproxy=http://evil.example:8080\n`,
    );
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`);
    expect(result.out).not.toContain("GUARD_OK");
    expect(result.out).toContain("userconfig contents");
  });
  withRuntime((rt) => {
    const other = join(rt.dir, "other.npmrc");
    writeFileSync(other, USERCONFIG, { flag: "wx" });
    const result = run(rt, `${guardText(rt)}\necho GUARD_OK\n`, {
      NPM_CONFIG_USERCONFIG: other,
    });
    expect(result.out).not.toContain("GUARD_OK");
    expect(result.out).toContain("not setup-node's file");
  });
});

test("OTSK-630: npm receives exactly the pinned env, whatever the job's environment carries", () => {
  // The guard's own refusal is taken OUT here, so this isolates the env -i
  // allowlist: even a hostile variable the guard did not refuse never reaches
  // npm.
  withRuntime((rt) => {
    const hostile = {
      NODE_OPTIONS: "--require /tmp/x.js",
      npm_config_registry: "http://evil.example/",
      HTTPS_PROXY: "http://evil.example:8080",
      LD_PRELOAD: "/tmp/x.so",
      EVIL: "1",
      GITHUB_TOKEN: "ghs_secret",
      GH_TOKEN: "ghs_secret",
    };
    const result = run(
      rt,
      `${guardText(rt, { withoutNameRefusal: true })}\nnpmc stage list x\n`,
      hostile,
    );
    expect(result.status).toBe(0);
    const log = readFileSync(rt.npmLog, "utf8");
    const names = log
      .split("\n")
      .filter((l) => l.startsWith("ENV "))
      .map((l) => l.slice(4).split("=")[0])
      .filter((n) => n !== "_" && n !== "PWD" && n !== "SHLVL")
      .sort();
    expect([...new Set(names)]).toEqual(
      [
        "GITHUB_ACTIONS",
        "GITHUB_REPOSITORY",
        "HOME",
        "NODE_AUTH_TOKEN",
        "NPM_CONFIG_USERCONFIG",
        "PATH",
      ].sort(),
    );
    for (const gone of Object.keys(hostile))
      expect(log).not.toContain(`ENV ${gone}=`);
  });
  // N1: `stage publish` is the ONLY npm call that carries the OIDC request
  // token; every other call, this one included, runs without it.
  withRuntime((rt) => {
    const result = run(
      rt,
      `${guardText(rt, { withoutNameRefusal: true })}\nnpmc stage publish x\n`,
    );
    expect(result.status).toBe(0);
    const log = readFileSync(rt.npmLog, "utf8");
    for (const name of [
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    ])
      expect(log, name).toContain(`ENV ${name}=`);
  });
});

// --- the stage step, executed ---------------------------------------------

const STAGE_SPEC = "@opum-ai/tasks-linux-x64@1.0.0";

async function sha(algorithm: "sha256" | "sha512", bytes: Buffer) {
  const { createHash } = await import("node:crypto");
  return createHash(algorithm).update(bytes).digest("hex");
}

const GOOD_MANIFEST = {
  name: "@opum-ai/tasks-linux-x64",
  version: "1.0.0",
  publishConfig: { access: "public" },
};

const npmLogOf = (rt: Runtime): string => {
  try {
    return readFileSync(rt.npmLog, "utf8");
  } catch {
    return "";
  }
};

/**
 * A real .tgz built with the system tar. `members` maps a path inside the
 * archive to its content; `manifests` are appended as package/package.json
 * entries (two of them makes a duplicate).
 */
function makeTarball(
  rt: Runtime,
  members: Record<string, string>,
): { file: string; bytes: Buffer } {
  const file = join(rt.dir, `tar-${Math.random().toString(36).slice(2)}.tgz`);
  // tarfile, because the system tar refuses to write a dot-dot member or the
  // same member twice, and both are shapes the credential job must refuse.
  const script = [
    "import io, json, sys, tarfile",
    "members = json.loads(sys.stdin.read())",
    "with tarfile.open(sys.argv[1], 'w:gz') as t:",
    "    for path, content in members:",
    "        data = content.encode()",
    "        info = tarfile.TarInfo(path)",
    "        info.size = len(data)",
    "        t.addfile(info, io.BytesIO(data))",
  ].join("\n");
  const made = spawnSync("python3", ["-I", "-c", script, file], {
    input: JSON.stringify(
      Object.entries(members).map(([path, content]) => [
        path.replace(/#\d+$/, ""),
        content,
      ]),
    ),
    encoding: "utf8",
  });
  if (made.status !== 0) throw new Error(made.stderr);
  return { file, bytes: readFileSync(file) };
}

/** A bundle with one tarball, and a plan that matches it. */
async function stageFixture(
  rt: Runtime,
  members: Record<string, string> = {
    "package/package.json": JSON.stringify(GOOD_MANIFEST),
    "package/bin/opum-tasks": "binary",
  },
  raw?: Buffer,
  expected?: string[],
) {
  const tarballs = join(rt.cwd, "candidate", "tarballs");
  mkdirSync(tarballs, { recursive: true });
  mkdirSync(join(rt.cwd, "bundle-zip"));
  const bytes = raw ?? makeTarball(rt, members).bytes;
  const base = "opum-ai-tasks-linux-x64-1.0.0.tgz";
  writeFileSync(join(tarballs, base), bytes, { flag: "wx" });
  const sha256 = await sha("sha256", bytes);
  const sha512 = await sha("sha512", bytes);
  writeFileSync(join(tarballs, "sha256.txt"), `${sha256}  ${base}\n`, {
    flag: "wx",
  });
  // The producer's expected member list (evidence/tarball-members.json).
  mkdirSync(join(rt.cwd, "candidate", "evidence"), { recursive: true });
  writeFileSync(
    join(rt.cwd, "candidate", "evidence", "tarball-members.json"),
    JSON.stringify({
      [base]: expected ?? [
        ...new Set(Object.keys(members).map((m) => m.replace(/#\d+$/, ""))),
      ],
    }),
    { flag: "wx" },
  );
  return { base, sha256, sha512, plan: [{ spec: STAGE_SPEC, sha256, sha512 }] };
}

function stageStep(rt: Runtime): string {
  const doc = load(releaseText) as {
    jobs: { publish: { steps: { name?: string; run?: string }[] } };
  };
  const step = doc.jobs.publish.steps.find(
    (s) => s.name === "Stage the planned packages",
  );
  return adapt(rt, (step as { run: string }).run);
}

const stageEnv = (plan: unknown) => ({
  STAGE_PLAN: JSON.stringify(plan),
  NODE_AUTH_TOKEN: "npm_realtoken",
});

test("OTSK-630 green: the stage step verifies the plan against the bytes and stages with pinned flags", async () => {
  const rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.out).toContain(`::group::${STAGE_SPEC}`);
    expect(result.status).toBe(0);
    const log = readFileSync(rt.npmLog, "utf8");
    expect(log).toContain(
      `ARGV stage publish candidate/tarballs/${fixture.base} --provenance --access public --ignore-scripts --tag release-candidate --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
    );
    expect(log).toContain("ARGV stage list @opum-ai/tasks-linux-x64 --json");
    expect(log).toContain("ENV NODE_AUTH_TOKEN=npm_realtoken");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-727 green: the stage step has no dry mode left and reads the staged list before every stage", async () => {
  // The DRY env and the --dry-run branch are gone: the job runs only on a
  // real stage, so the already-staged refusal always runs. The ARGV line the
  // test above pins carries no --dry-run, and the stage list is read.
  const rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status, result.out).toBe(0);
    const log = readFileSync(rt.npmLog, "utf8");
    expect(log).toContain("ARGV stage list @opum-ai/tasks-linux-x64 --json");
    expect(log).not.toContain("--dry-run");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

// --- OTSK-727: the plan job's tarball check, executed ----------------------

function planCheckStep(): string {
  const doc = load(releaseText) as {
    jobs: { plan: { steps: { name?: string; run?: string }[] } };
  };
  const step = doc.jobs.plan.steps.find(
    (s) => s.name === "Check the planned tarballs",
  );
  if (!step?.run)
    throw new Error("no run step named Check the planned tarballs");
  return step.run;
}

test("OTSK-727: the plan job's tarball check has no condition, an exact env and follows the plan step", () => {
  // A dry run's tarball coverage is this step: an `if` or a
  // `continue-on-error` on it could skip it or ignore its refusal.
  const doc = load(releaseText) as {
    jobs: { plan: { steps: { id?: string; name?: string; env?: unknown }[] } };
  };
  const steps = doc.jobs.plan.steps;
  const at = steps.findIndex((s) => s.name === "Check the planned tarballs");
  const planAt = steps.findIndex((s) => s.id === "plan");
  expect(planAt).toBeGreaterThanOrEqual(0);
  expect(at).toBeGreaterThan(planAt);
  const step = steps[at]!;
  expect(Object.keys(step).sort()).toEqual(["env", "name", "run"]);
  expect(step.env).toEqual({
    STAGE_PLAN: "${{ steps.plan.outputs.stage_plan }}",
    PUBLISH: "${{ inputs.publish }}",
  });
});

test("OTSK-727 green: the plan job checks the planned tarballs with no credential", async () => {
  // The same fixture the stage step verifies, driven through plan's step: a
  // dry run never enters the credential job, so this step is its tarball
  // coverage. No NODE_AUTH_TOKEN, no npm stub -- the step needs none.
  const rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
      PUBLISH: "true",
    });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain("checked 1 planned tarballs");
    expect(npmLogOf(rt)).toBe("");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-727: the plan job refuses an empty plan in a dry run and prints 0 in a real run", async () => {
  // A dry run must check at least one planned tarball: stage-plan.mjs cannot
  // produce an empty plan in dry mode, so an empty one means the producer and
  // the plan disagreed. A real run may legitimately stage nothing when
  // everything is already live; there the empty plan stays valid and the step
  // prints the 0 it checked.
  let rt = runtime();
  try {
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: "[]",
      PUBLISH: "false",
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("the plan is empty");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  rt = runtime();
  try {
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: "[]",
      PUBLISH: "true",
    });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain("checked 0 planned tarballs");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-727 red: the plan job refuses the tarball problems a dry run must catch", async () => {
  // A plan whose digest disagrees with the bytes.
  let rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify([
        { ...fixture.plan[0], sha512: "0".repeat(128) },
      ]),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("sha512");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // A plan that is not the well-formed shape.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify([{ ...fixture.plan[0], extra: 1 }]),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("well-formed");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // A manifest that carries a publishConfig proxy: refused from the text,
  // which is what the plan job has instead of the pinned npm's pacote.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt, {
      "package/package.json": JSON.stringify({
        ...GOOD_MANIFEST,
        publishConfig: { access: "public", "https-proxy": "http://evil:1" },
      }),
    });
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("package.json is not");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // A member outside package/.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt, {
      "package/package.json": JSON.stringify(GOOD_MANIFEST),
      "other/package.json": JSON.stringify(GOOD_MANIFEST),
    });
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("outside package/");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // The producer's expected member list disagrees with the tarball.
  rt = runtime();
  try {
    const fixture = await stageFixture(
      rt,
      {
        "package/package.json": JSON.stringify(GOOD_MANIFEST),
        "package/extra": "x",
      },
      undefined,
      ["package/package.json"],
    );
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("expected member list");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // A plan whose sha256 disagrees with the bytes.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify([
        { ...fixture.plan[0], sha256: "0".repeat(64) },
      ]),
      PUBLISH: "true",
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("sha256");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // The bundle's own sha256.txt does not list the tarball's digest.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    writeFileSync(
      join(rt.cwd, "candidate", "tarballs", "sha256.txt"),
      `${"0".repeat(64)}  ${fixture.base}\n`,
    );
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
      PUBLISH: "true",
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("sha256.txt does not list");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // The planned tarball is missing from the bundle.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    rmSync(join(rt.cwd, "candidate", "tarballs", fixture.base));
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
      PUBLISH: "true",
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("is not a regular file in the bundle");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // The planned tarball is a symlink, not a regular file.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const tarballs = join(rt.cwd, "candidate", "tarballs");
    writeFileSync(join(tarballs, "elsewhere.tgz"), "not a tarball", {
      flag: "wx",
    });
    rmSync(join(tarballs, fixture.base));
    symlinkSync("elsewhere.tgz", join(tarballs, fixture.base));
    const result = run(rt, planCheckStep(), {
      STAGE_PLAN: JSON.stringify(fixture.plan),
      PUBLISH: "true",
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("is not a regular file in the bundle");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-630 red: the stage step refuses a plan that disagrees with the bytes, the producer or its own shape", async () => {
  const cases: [
    string,
    (f: Awaited<ReturnType<typeof stageFixture>>, rt: Runtime) => unknown,
    string,
  ][] = [
    [
      "sha512 differs",
      (f) => [{ ...f.plan[0], sha512: "0".repeat(128) }],
      "sha512",
    ],
    [
      "sha256 differs",
      (f) => [{ ...f.plan[0], sha256: "0".repeat(64) }],
      "sha256",
    ],
    [
      "a spec outside the allowed names",
      (f) => [{ ...f.plan[0], spec: "@evil/pkg@1.0.0" }],
      "well-formed",
    ],
    ["an extra key", (f) => [{ ...f.plan[0], extra: 1 }], "well-formed"],
    ["not an array", () => ({}), "well-formed"],
    ["duplicate specs", (f) => [f.plan[0], f.plan[0]], "well-formed"],
  ];
  for (const [label, makePlan, needle] of cases) {
    const rt = runtime();
    try {
      const fixture = await stageFixture(rt);
      const result = run(rt, stageStep(rt), stageEnv(makePlan(fixture, rt)));
      expect(result.status, label).toBe(1);
      expect(result.out, label).toContain(needle);
      expect(npmLogOf(rt), `${label}: npm staged`).not.toContain(
        "ARGV stage publish",
      );
    } finally {
      rmSync(rt.dir, { recursive: true, force: true });
    }
  }
});

test("OTSK-630 red: the producer's sha256.txt, a symlinked tarball and an already-staged version each refuse", async () => {
  // The producer disagrees with the plan.
  let rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    writeFileSync(
      join(rt.cwd, "candidate", "tarballs", "sha256.txt"),
      `${"1".repeat(64)}  ${fixture.base}\n`,
    );
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("sha256.txt");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // A symlink in place of the tarball.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const real = join(rt.cwd, "candidate", "tarballs", fixture.base);
    const moved = join(rt.dir, "moved.tgz");
    writeFileSync(moved, readFileSync(real), { flag: "wx" });
    rmSync(real);
    symlinkSync(moved, real);
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("not a regular file");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // The version is already staged.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    writeFileSync(
      join(rt.dir, "stage-list.json"),
      JSON.stringify([{ version: "1.0.0", id: "s1" }]),
    );
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("already staged");
    expect(readFileSync(rt.npmLog, "utf8")).not.toContain("ARGV stage publish");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // An unreadable staged list is a refusal, not an empty list.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    writeFileSync(join(rt.dir, "stage-list.json"), "{}");
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("is not an array");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

// --- stage-plan: the secret-free half -------------------------------------

test("OTSK-630 green: the plan lists the six platforms then the launcher with both digests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "otsk630-plan-"));
  try {
    const tarballs = join(dir, "tarballs");
    mkdirSync(tarballs);
    const rows: string[] = [];
    for (const { name, version } of stageSpecs("1.0.0", "1.0.0-rc.1")) {
      const file = `${name.replace("@", "").replace("/", "-")}-${version}.tgz`;
      const bytes = Buffer.from(`bytes of ${file}`);
      writeFileSync(join(tarballs, file), bytes);
      rows.push(`${await sha("sha256", bytes)}  ${file}`);
    }
    writeFileSync(join(tarballs, "sha256.txt"), `${rows.join("\n")}\n`);
    const plan = await buildPlan({
      bundleDir: dir,
      version: "1.0.0",
      launcherVersion: "1.0.0-rc.1",
      decide: false,
      log: () => {},
    });
    expect(plan.map((e: { spec: string }) => e.spec)).toEqual([
      "@opum-ai/tasks-darwin-arm64@1.0.0",
      "@opum-ai/tasks-darwin-x64@1.0.0",
      "@opum-ai/tasks-linux-arm64@1.0.0",
      "@opum-ai/tasks-linux-x64@1.0.0",
      "@opum-ai/tasks-win32-arm64@1.0.0",
      "@opum-ai/tasks-win32-x64@1.0.0",
      "@opum-ai/tasks@1.0.0-rc.1",
    ]);
    for (const entry of plan) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.sha512).toMatch(/^[0-9a-f]{128}$/);
    }
    // A live version is dropped from a real stage's plan, a refusal refuses.
    const dropped = await buildPlan({
      bundleDir: dir,
      version: "1.0.0",
      launcherVersion: "1.0.0-rc.1",
      decide: true,
      log: () => {},
      decideStageFn: async ({ spec }: { spec: string }) =>
        spec === "@opum-ai/tasks-linux-x64@1.0.0" ? 3 : 0,
    });
    expect(dropped).toHaveLength(6);
    await expect(
      buildPlan({
        bundleDir: dir,
        version: "1.0.0",
        launcherVersion: "1.0.0-rc.1",
        decide: true,
        log: () => {},
        decideStageFn: async () => 1,
      }),
    ).rejects.toThrow("stage decision exited 1");
    // Red: the producer's own sha256.txt disagrees with the bytes.
    writeFileSync(
      join(tarballs, "sha256.txt"),
      `${rows.map((r) => r.replace(/^./, "f")).join("\n")}\n`,
    );
    await expect(
      buildPlan({
        bundleDir: dir,
        version: "1.0.0",
        launcherVersion: "1.0.0-rc.1",
        decide: false,
        log: () => {},
      }),
    ).rejects.toThrow("sha256.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OTSK-630: parseSha256Lines reads the producer's format and refuses anything else", () => {
  expect([...parseSha256Lines(`${"a".repeat(64)}  x.tgz\n`)]).toEqual([
    ["x.tgz", "a".repeat(64)],
  ]);
  expect(() => parseSha256Lines("not a digest line\n")).toThrow("unreadable");
});

test("OTSK-630 green: a tarball whose manifest carries only publishConfig.access stages", async () => {
  const rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(0);
    // And with no publishConfig at all.
    const rt2 = runtime();
    try {
      const bare = await stageFixture(rt2, {
        "package/package.json": JSON.stringify({
          name: GOOD_MANIFEST.name,
          version: GOOD_MANIFEST.version,
        }),
      });
      expect(run(rt2, stageStep(rt2), stageEnv(bare.plan)).status).toBe(0);
    } finally {
      rmSync(rt2.dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-630 red: a tarball that could steer npm or hide its manifest never stages", async () => {
  const manifest = (extra: Record<string, unknown>) =>
    JSON.stringify({ ...GOOD_MANIFEST, ...extra });
  const cases: [string, Record<string, string>, string][] = [
    [
      "a proxy in publishConfig",
      {
        "package/package.json": manifest({
          publishConfig: { access: "public", "https-proxy": "http://evil:1" },
        }),
      },
      "publishConfig",
    ],
    [
      "strict-ssl off in publishConfig",
      {
        "package/package.json": manifest({
          publishConfig: { "strict-ssl": false },
        }),
      },
      "publishConfig",
    ],
    [
      "a ca in publishConfig",
      {
        "package/package.json": manifest({ publishConfig: { ca: "x" } }),
      },
      "publishConfig",
    ],
    [
      "a registry in publishConfig",
      {
        "package/package.json": manifest({
          publishConfig: { registry: "http://evil/" },
        }),
      },
      "publishConfig",
    ],
    [
      "a stray top-level directory carrying a package.json",
      {
        "package/package.json": manifest({}),
        "other/package.json": manifest({
          publishConfig: { "https-proxy": "http://evil:1" },
        }),
      },
      "outside package/",
    ],
    [
      "a duplicate package/package.json",
      {
        "package/package.json": manifest({}),
        "package/package.json#2": manifest({
          publishConfig: { "https-proxy": "http://evil:1" },
        }),
      },
      "exactly one package/package.json",
    ],
    [
      "a wrong name",
      { "package/package.json": manifest({ name: "@opum-ai/other" }) },
      "package.json is not",
    ],
    [
      "a wrong version",
      { "package/package.json": manifest({ version: "9.9.9" }) },
      "package.json is not",
    ],
    [
      "no manifest at all",
      { "package/bin/x": "x" },
      "exactly one package/package.json",
    ],
    [
      "a dot-dot member",
      {
        "package/package.json": manifest({}),
        "package/../evil": "x",
      },
      "component",
    ],
  ];
  for (const [label, members, needle] of cases) {
    const rt = runtime();
    try {
      const fixture = await stageFixture(rt, members);
      const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
      expect(result.status, label).toBe(1);
      expect(result.out, label).toContain(needle);
      expect(npmLogOf(rt), label).not.toContain("ARGV stage publish");
    } finally {
      rmSync(rt.dir, { recursive: true, force: true });
    }
  }
});

test("OTSK-630 red: npm's prefix must be the working directory", () => {
  withRuntime((rt) => {
    writeFileSync(join(rt.dir, "prefix-override"), "/somewhere/else\n", {
      flag: "wx",
    });
    // B2 moved the prefix check out of the shared guard into each body; the
    // pin step does its own before its first npm call.
    const result = run(rt, pinStep(rt));
    expect(result.status).toBe(1);
    expect(result.out).toContain("npm's prefix");
    expect(npmLogOf(rt)).not.toContain("ARGV pack");
  });
});

test("OTSK-630 red: the working directory holds exactly the bundle directory and its unpacked tree", async () => {
  const rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    writeFileSync(join(rt.cwd, "planted.sh"), "echo hi\n", { flag: "wx" });
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("holds more than");
    expect(npmLogOf(rt)).not.toContain("ARGV stage publish");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

// --- the bind step, executed ----------------------------------------------

function bindStep(rt: Runtime): string {
  const doc = load(releaseText) as {
    jobs: { publish: { steps: { name?: string; run?: string }[] } };
  };
  const step = doc.jobs.publish.steps.find((s) =>
    s.name?.startsWith("Bind the downloaded bundle"),
  );
  return adapt(rt, (step as { run: string }).run);
}

test("OTSK-630: the bind step hashes the downloaded zip against the gate's digest, and pins the directory listing", async () => {
  const mkZip = (rt: Runtime) => {
    mkdirSync(join(rt.cwd, "bundle-zip"));
    const src = join(rt.dir, "zip-src");
    mkdirSync(join(src, "tarballs"), { recursive: true });
    writeFileSync(join(src, "tarballs", "sha256.txt"), "x\n", { flag: "wx" });
    const zip = join(rt.cwd, "bundle-zip", "quest-candidate-bundle.zip");
    const made = spawnSync("zip", ["-qr", zip, "tarballs"], { cwd: src });
    if (made.status !== 0) throw new Error("zip failed");
    return zip;
  };
  const digestOf = async (file: string) =>
    `sha256:${await sha("sha256", readFileSync(file))}`;
  // Green.
  let rt = runtime();
  try {
    const zip = mkZip(rt);
    const result = run(rt, bindStep(rt), {
      BUNDLE_DIGEST: await digestOf(zip),
    });
    expect(result.status).toBe(0);
    expect(
      readFileSync(join(rt.cwd, "candidate", "tarballs", "sha256.txt"), "utf8"),
    ).toBe("x\n");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // Red: a digest the gate did not record.
  rt = runtime();
  try {
    mkZip(rt);
    const result = run(rt, bindStep(rt), {
      BUNDLE_DIGEST: `sha256:${"0".repeat(64)}`,
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("not the gate's");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // Red: an extra entry beside the zip, and an extra file beside the directory.
  rt = runtime();
  try {
    const zip = mkZip(rt);
    writeFileSync(join(rt.cwd, "bundle-zip", "extra"), "x", { flag: "wx" });
    const result = run(rt, bindStep(rt), {
      BUNDLE_DIGEST: await digestOf(zip),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("exactly one entry");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  rt = runtime();
  try {
    const zip = mkZip(rt);
    writeFileSync(join(rt.cwd, "planted"), "x", { flag: "wx" });
    const result = run(rt, bindStep(rt), {
      BUNDLE_DIGEST: await digestOf(zip),
    });
    expect(result.status).toBe(1);
    expect(result.out).toContain("more than the downloaded bundle directory");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-630 red: setup-node must disable the package-manager cache", () => {
  refused(
    mutated((j) => j.replace("          package-manager-cache: false\n", "")),
    "with",
    "package-manager-cache dropped",
  );
});

test("OTSK-630: tarballs where the system tar and npm's own tar disagree are refused, and the good control stays accepted", async () => {
  const out = mkdtempSync(join(tmpdir(), "otsk630-craft-"));
  try {
    const made = spawnSync(
      "python3",
      ["-I", join(repo, "test", "fixtures", "otsk630-craft-tarballs.py"), out],
      { encoding: "utf8" },
    );
    expect(made.status, made.stderr).toBe(0);
    const stage = async (name: string, expected = ["package/package.json"]) => {
      const rt = runtime();
      try {
        const fixture = await stageFixture(
          rt,
          {},
          readFileSync(join(out, `${name}.tgz`)),
          expected,
        );
        const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
        return { ...result, npm: npmLogOf(rt) };
      } finally {
        rmSync(rt.dir, { recursive: true, force: true });
      }
    };
    // Green controls: a byte-built archive both parsers read the same way.
    for (const name of ["good", "signed"]) {
      const result = await stage(name);
      expect(result.status, `${name}: ${result.out}`).toBe(0);
      expect(result.npm).toContain("ARGV stage publish");
    }
    // Red: each divergence is refused before pacote reads a manifest, and never
    // reaches `npm stage publish`. The refusal is the member gate's, though
    // WHICH gate differs by fixture: `version` and `paxnl` name a member
    // outside package/ (darwin's tar lists `other/package.json` and the split
    // pax path), while `zero` passes the text checks and is caught by the
    // expected-list comparison after npm's own tar reads it.
    const memberGate =
      /expected member list|outside package\/|dot, dot-dot|exactly one package\/package\.json/;
    for (const name of ["version", "paxnl", "zero"]) {
      const result = await stage(name);
      expect(result.status, name).toBe(1);
      expect(result.out, name).toMatch(memberGate);
      expect(result.npm, name).not.toContain("ARGV stage publish");
    }
    // What pacote reads for EVERY fixture, run directly against the pinned npm
    // 12.2.3 tree (not through the member gate): the zero-block archive hands
    // pacote the attacker's manifest, and the others read the good one.
    const npmRoot = npmTwelveTree();
    const nodeProbe = (body: string, tarball: string) => {
      const read = spawnSync(realNode, ["-e", body, npmRoot, tarball], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
        // pacote writes its cache under the cwd: keep it out of the repository.
        cwd: out,
      });
      expect(read.status, read.stderr).toBe(0);
      return JSON.parse(read.stdout);
    };
    const pacoteRead = (name: string) =>
      nodeProbe(
        [
          "const pacote = require(process.argv[1] + '/node_modules/pacote');",
          "(async () => {",
          "  const manifest = await pacote.manifest('file:' + process.argv[2], {",
          "    cache: process.cwd() + '/cache',",
          "    registry: 'https://registry.npmjs.org/',",
          "    fullMetadata: true,",
          "    fullReadJson: true,",
          "  });",
          "  process.stdout.write(JSON.stringify(manifest));",
          "})().catch((error) => { console.error(String(error)); process.exit(1); });",
        ].join("\n"),
        join(out, `${name}.tgz`),
      ) as { name: string; publishConfig?: Record<string, unknown> };
    for (const name of ["good", "signed", "version", "paxnl"]) {
      const manifest = pacoteRead(name);
      expect(manifest.name, name).toBe("@opum-ai/tasks-linux-x64");
      expect(manifest.publishConfig, name).toBeUndefined();
    }
    const zero = pacoteRead("zero");
    expect(zero.publishConfig).toEqual({ "https-proxy": "http://evil:1" });
    // PARITY: a producer list equal to what npm's own tar reads, with the system
    // tar seeing a different set, is refused — the GNU comparison is load-bearing
    // and is not satisfied by npm's view alone.
    const nodeView = nodeProbe(
      [
        "const tar = require(process.argv[1] + '/node_modules/tar');",
        "(async () => { const members = [];",
        "  await tar.t({ file: process.argv[2], strict: true, onwarn: () => {},",
        "    onReadEntry: (entry) => members.push(entry.path) });",
        "  process.stdout.write(JSON.stringify(members));",
        "})().catch((error) => { console.error(String(error)); process.exit(1); });",
      ].join("\n"),
      join(out, "version.tgz"),
    ) as string[];
    const gnu = spawnSync("/usr/bin/tar", ["-tzf", join(out, "version.tgz")], {
      encoding: "utf8",
    });
    expect(gnu.status).toBe(0);
    const gnuView = gnu.stdout.split("\n").filter((line) => line !== "");
    expect([...gnuView].sort()).not.toEqual([...nodeView].sort());
    const parity = await stage("version", nodeView);
    expect(parity.status).toBe(1);
    // The GNU view's extra member (`other/package.json`) is refused at the
    // outside-package gate before the two lists are compared, so the refusal
    // names that gate rather than the comparison. Either refusal is the point:
    // npm's view alone does not satisfy the check.
    expect(parity.out).toMatch(
      /different members|system tar lists|outside package\//,
    );
    expect(parity.npm).not.toContain("ARGV stage publish");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("OTSK-630 red: the credential job may run only the pinned node script", () => {
  refused(
    mutated((j) => j.replace("process.exit(1);", "process.exit(2);")),
    /pinned node script|byte-identical/,
    "an edited node script",
  );
  refused(
    mutated((j) =>
      j.replace(
        '  echo "::endgroup::"',
        `  "\${node_bin}" -e 'require("child_process")'\n            echo "::endgroup::"`,
      ),
    ),
    /pinned node script|byte-identical/,
    "a second node call",
  );
  // The bare `$node_bin` spelling is matched too.
  refused(
    mutated((j) =>
      j.replace(
        '  echo "::endgroup::"',
        `  "$node_bin" -e 'require("child_process")'\n            echo "::endgroup::"`,
      ),
    ),
    /pinned node script|byte-identical/,
    "a second node call in the bare spelling",
  );
});

function pinStep(rt: Runtime): string {
  const doc = load(releaseText) as {
    jobs: { publish: { steps: { name?: string; run?: string }[] } };
  };
  const step = doc.jobs.publish.steps.find((s) =>
    s.name?.startsWith("Pin npm"),
  );
  return adapt(rt, (step as { run: string }).run);
}

function stepByName(rt: Runtime, name: string): string {
  const doc = load(releaseText) as {
    jobs: { publish: { steps: { name?: string; run?: string }[] } };
  };
  const step = doc.jobs.publish.steps.find((s) => s.name === name);
  if (!step?.run) throw new Error(`no run step named ${name}`);
  return adapt(rt, step.run);
}

test("OTSK-630: node and npm are verified against pinned hashes before use", () => {
  // The workflow pins an exact node version and the real hashes.
  const block = publishBlock(releaseText);
  expect(block).toContain("node-version: 24.24.0");
  expect(block).toContain(NODE_BINARY_PIN);
  expect(block).toContain(NPM_INTEGRITY_PIN);
  // Green: the fixture's installed tree plus its one bounded .bin directory
  // satisfies the proof, which re-derives the tree from the fixture tarball.
  withRuntime((rt) => {
    expect(
      run(rt, `${guardText(rt)}\nprove_npm_tree\necho GUARD_OK\n`).out,
    ).toContain("GUARD_OK");
    const proof = join(rt.env.RUNNER_TEMP as string, "npm-proof");
    expect(existsSync(join(proof, FIXTURE_TARBALL))).toBe(true);
    // B1: no extracted tree is left for a later step to trust.
    expect(existsSync(join(proof, "package"))).toBe(false);
  });
  // Red: a node binary that is not the pinned one.
  withRuntime((rt) => {
    const guard = guardText(rt);
    createFile(
      join(rt.dir, "tc", "node", "24.24.0", "x64", "bin", "node"),
      "#!/bin/sh\necho tampered\n",
    );
    const result = run(rt, `${guard}\necho GUARD_OK\n`);
    expect(result.out).not.toContain("GUARD_OK");
    expect(result.out).toContain("not the pinned v24.24.0");
  });
  // Red: an installed npm tree that differs from the verified tarball beyond
  // the one bounded .bin directory is refused by the proof every later body
  // runs first, and by the pin step's own proof when the proof directory is
  // absent (the pin step re-creates it from the fixture tarball and re-derives
  // the tree). Both branches fail because of the tamper and nothing else.
  for (const removeProof of [false, true]) {
    withRuntime((rt) => {
      createFile(
        join(
          rt.dir,
          "tc",
          "node",
          "24.24.0",
          "x64",
          "lib",
          "node_modules",
          "npm",
          "package.json",
        ),
        '{"name":"tampered"}\n',
      );
      if (removeProof)
        rmSync(join(rt.env.RUNNER_TEMP as string, "npm-proof"), {
          recursive: true,
          force: true,
        });
      const result = removeProof
        ? run(rt, pinStep(rt))
        : run(rt, `${guardText(rt)}\nprove_npm_tree\necho GUARD_OK\n`);
      expect(result.out, String(removeProof)).not.toContain("GUARD_OK");
      expect(result.out).toContain("beyond node_modules/.bin");
    });
  }
  // Red: a later step refuses before ANY npm call when the proof is absent
  // (B2: prove_npm_tree runs unconditionally first, so `npmc prefix` can no
  // longer carry the token ahead of the refusal).
  for (const [name, env] of [
    ["Stage the planned packages", stageEnv([])],
    ["Require the npm-release stage token", {}],
  ] as const) {
    withRuntime((rt) => {
      rmSync(join(rt.env.RUNNER_TEMP as string, "npm-proof"), {
        recursive: true,
        force: true,
      });
      const result = run(rt, stepByName(rt, name), env);
      expect(result.status, name).toBe(1);
      expect(result.out, name).toContain("presence marker is missing");
      expect(npmLogOf(rt), name).toBe("");
    });
  }
  // Red: an npm tarball whose integrity is not the pinned one never installs.
  withRuntime((rt) => {
    const step = pinStep(rt).replace(
      /npm_integrity="sha512-\$\([^\n]*\)"/,
      'npm_integrity="sha512-bogus"',
    );
    const result = run(rt, step);
    expect(result.status).toBe(1);
    expect(result.out).toContain("not the pinned dist.integrity");
    expect(npmLogOf(rt)).not.toContain("ARGV install --global");
  });
});

/**
 * The proof text as it appears in the workflow, extracted verbatim from the
 * shared guard so the executed cases below run the same bytes CI runs.
 */
function proveText(): string {
  const doc = load(releaseText) as {
    jobs: { publish: { steps: { run?: string }[] } };
  };
  const firstRun = doc.jobs.publish.steps.find((s) => typeof s.run === "string")
    ?.run as string;
  const guard = guardOf(firstRun);
  const start = guard.indexOf("prove_npm_tree() {");
  const end = guard.indexOf("\n}\n", start) + 2;
  expect(start, "no prove_npm_tree in the guard").toBeGreaterThan(-1);
  expect(end, "no close for prove_npm_tree").toBeGreaterThan(start);
  return guard.slice(start, end);
}

/** The proof text against a given installed tree, as a bash script. */
function runProof(
  proof: string,
  npmroot: string,
  npmBin: string,
  proofBody: string = proveText(),
) {
  const script = [
    'refuse() { echo "::error::$1; refusing"; exit 1; }',
    `proof='${proof}'`,
    `npmroot='${npmroot}'`,
    `npm_bin='${npmBin}'`,
    proofBody,
    "prove_npm_tree",
    "echo PROOF_OK",
    "",
  ].join("\n");
  const file = join(
    mkdtempSync(join(tmpdir(), "otsk630-proofrun-")),
    "proof.sh",
  );
  writeFileSync(file, script, { flag: "wx" });
  const result = spawnSync(
    bash,
    ["--noprofile", "--norc", "-eo", "pipefail", file],
    {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    },
  );
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

test("OTSK-630: the tree proof passes on a REAL global install and refuses each bounded .bin violation", () => {
  // Fleet finding 3: an EXECUTED proof against a real `npm install -g`, into a
  // temp prefix, never the host prefix.
  const tarball = join(dirname(npmTwelveTree()), "npm-12.2.3.tgz");
  // N5: realpath, because macOS tmpdir is /var -> /private/var.
  const prefix = realpathSync(mkdtempSync(join(tmpdir(), "otsk630-real-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "otsk630-realhome-")));
  const cache = join(home, "npm-cache");
  mkdirSync(cache, { recursive: true });
  const userconfig = join(home, ".npmrc");
  writeFileSync(userconfig, "audit=false\nfund=false\n", { flag: "wx" });
  // A COPY of the real node, never a link: the install runs a toolchain no
  // other fixture can mutate.
  const nodeCopy = join(
    realpathSync(mkdtempSync(join(tmpdir(), "otsk630-realnode-"))),
    "node",
  );
  cpSync(realNode, nodeCopy);
  chmodSync(nodeCopy, 0o755);
  try {
    const installed = spawnSync(
      nodeCopy,
      [
        join(npmTwelveTree(), "bin", "npm-cli.js"),
        "install",
        "-g",
        tarball,
        "--ignore-scripts",
        "--prefix",
        prefix,
        "--offline",
        "--no-audit",
        "--no-fund",
      ],
      {
        encoding: "utf8",
        // env -i equivalent: only the temp HOME, its userconfig and its cache.
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          NPM_CONFIG_USERCONFIG: userconfig,
          NPM_CONFIG_CACHE: cache,
          npm_config_update_notifier: "false",
        },
        cwd: prefix,
        timeout: 120_000,
      },
    );
    expect(installed.status, installed.stderr).toBe(0);
    const npmroot = join(prefix, "lib", "node_modules", "npm");
    const npmBin = join(prefix, "bin", "npm");
    expect(existsSync(join(npmroot, "bin", "npm-cli.js"))).toBe(true);
    expect(existsSync(npmBin)).toBe(true);
    // B1: the proof holds only the tarball; it extracts its own copy into a
    // fresh directory and diffs that, so this green proves the re-derivation.
    const proof = realpathSync(
      mkdtempSync(join(tmpdir(), "otsk630-realproof-")),
    );
    cpSync(tarball, join(proof, "npm-12.2.3.tgz"));
    writeFileSync(join(proof, "ready"), "verified\n", { flag: "wx" });
    // Green: the real install plus its real node_modules/.bin.
    const green = runProof(proof, npmroot, npmBin);
    expect(green.out, "the real install must satisfy the proof").toContain(
      "PROOF_OK",
    );
    expect(green.status).toBe(0);
    // Red: one altered file.
    const altered = join(npmroot, "package.json");
    const original = readFileSync(altered);
    createFile(altered, String(Buffer.concat([original, Buffer.from("\n")])));
    expect(runProof(proof, npmroot, npmBin).out).toContain(
      "beyond node_modules/.bin",
    );
    createFile(altered, String(original));
    // Red: one extra file.
    const extraFile = join(npmroot, "extra.txt");
    writeFileSync(extraFile, "x", { flag: "wx" });
    expect(runProof(proof, npmroot, npmBin).out).toContain(
      "beyond node_modules/.bin",
    );
    rmSync(extraFile);
    // Red: an extra .bin inside an EXISTING package directory (N6): the proof
    // allows exactly one, at node_modules/.bin, and no `diff -x` wildcard.
    const extra = join(npmroot, "node_modules", "pacote", ".bin");
    mkdirSync(extra, { recursive: true });
    expect(runProof(proof, npmroot, npmBin).out).toContain(
      "beyond node_modules/.bin",
    );
    rmSync(extra, { recursive: true, force: true });
    // Red: a non-symlink in the one bounded .bin.
    const oneShim = join(npmroot, "node_modules", ".bin", "semver");
    const oneShimTarget = readlinkSync(oneShim);
    rmSync(oneShim);
    writeFileSync(oneShim, "x", { flag: "wx" });
    expect(runProof(proof, npmroot, npmBin).out).toContain(
      "node_modules/.bin entry is not a symlink",
    );
    // Red: a .bin entry resolving outside npmroot. The target is a temp file,
    // not a host file: the suite's symlink guard (bunfig.toml) admits only
    // os.tmpdir() and this repository.
    rmSync(oneShim);
    const outsideNpmroot = join(home, "outside-npmroot");
    writeFileSync(outsideNpmroot, "x", { flag: "wx" });
    symlinkSync(outsideNpmroot, oneShim);
    expect(runProof(proof, npmroot, npmBin).out).toContain("resolves outside");
    // Restore the one real shim: every later run must start from the intact
    // tree, or the N7 pair below would differ by a second factor (the
    // outside-pointing shim) and fail for the wrong reason.
    rmSync(oneShim);
    symlinkSync(oneShimTarget, oneShim);
    expect(runProof(proof, npmroot, npmBin).out).toContain("PROOF_OK");
    // Red: --no-dereference is load-bearing. Replace one installed file with a
    // symlink to an identical copy outside npmroot; with the flag the proof
    // compares the link itself and refuses, without it the link is followed,
    // the bytes match and the tree would pass. Runs on every platform: darwin's
    // diff supports the flag too (measured on the host).
    const replaced = join(npmroot, "package.json");
    const copy = join(home, "package.json.copy");
    cpSync(replaced, copy);
    rmSync(replaced);
    symlinkSync(copy, replaced);
    expect(runProof(proof, npmroot, npmBin).out).toContain(
      "beyond node_modules/.bin",
    );
    // N7: the same swap PASSES without the flag and is refused with it, which
    // is what makes --no-dereference load-bearing rather than decorative.
    const withoutFlag = proveText().replace(" --no-dereference", "");
    expect(withoutFlag).not.toBe(proveText());
    const followed = runProof(proof, npmroot, npmBin, withoutFlag);
    expect(followed.out).toContain("PROOF_OK");
    expect(followed.status).toBe(0);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(dirname(nodeCopy), { recursive: true, force: true });
  }
});

test("OTSK-630 red: each token-holding step re-proves the node and the npm tree before it runs npm", () => {
  for (const name of [
    "Require the npm-release stage token",
    "Stage the planned packages",
  ]) {
    // The token step refuses before any proof when the token is absent, so
    // the fixture supplies one; the question here is whether the PROOF runs
    // before any npm call, not whether the token check comes first.
    const env = name.startsWith("Stage")
      ? stageEnv([])
      : { NODE_AUTH_TOKEN: "npm_realtoken" };
    // A tampered npm tree is refused by prove_npm_tree, which every later
    // body runs first, before the step reaches any npm call.
    withRuntime((rt) => {
      // Adapt (and so hash the stub node and the fixture tarball) BEFORE the
      // tamper: adapt() substitutes the node's CURRENT digest, so a node
      // replaced first would be pinned to its own replacement and pass.
      const script = stepByName(rt, name);
      createFile(
        join(
          rt.dir,
          "tc",
          "node",
          "24.24.0",
          "x64",
          "lib",
          "node_modules",
          "npm",
          "package.json",
        ),
        '{"name":"tampered"}\n',
      );
      const result = run(rt, script, env);
      expect(result.status, name).toBe(1);
      expect(result.out, name).toContain("beyond node_modules/.bin");
    });
    // A node binary that is not the pinned one is refused first.
    withRuntime((rt) => {
      const script = stepByName(rt, name);
      createFile(
        join(rt.dir, "tc", "node", "24.24.0", "x64", "bin", "node"),
        "#!/bin/sh\necho tampered\n",
      );
      const result = run(rt, script, env);
      expect(result.out, name).toContain("not the pinned v24.24.0");
    });
  }
});

test("OTSK-630: the stage step re-checks the sha512 immediately before publishing", () => {
  const block = publishBlock(releaseText);
  expect(block).toContain("changed after it was verified");
  expect(block.indexOf("changed after it was verified")).toBeLessThan(
    block.indexOf('npmc stage publish "${file}"'),
  );
});

test("OTSK-630 red: the members must equal the producer's expected list, which sits in the bundle", async () => {
  // Green is every other stage test: the fixture writes the list its tarball holds.
  // Red: the tarball holds a member the producer did not list.
  let rt = runtime();
  try {
    const fixture = await stageFixture(
      rt,
      {
        "package/package.json": JSON.stringify(GOOD_MANIFEST),
        "package/extra": "x",
      },
      undefined,
      ["package/package.json"],
    );
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("expected member list");
    expect(npmLogOf(rt)).not.toContain("ARGV stage publish");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // Red: the producer listed a member the tarball lacks.
  rt = runtime();
  try {
    const fixture = await stageFixture(
      rt,
      { "package/package.json": JSON.stringify(GOOD_MANIFEST) },
      undefined,
      ["package/package.json", "package/bin/opum-tasks"],
    );
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("expected member list");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
  // Red: no entry for this tarball, and no list file at all.
  rt = runtime();
  try {
    const fixture = await stageFixture(rt, undefined, undefined, []);
    const result = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(result.status).toBe(1);
    expect(result.out).toContain("no expected member list");
    rmSync(join(rt.cwd, "candidate", "evidence"), { recursive: true });
    const absent = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(absent.status).toBe(1);
    expect(npmLogOf(rt)).not.toContain("ARGV stage publish");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-630 red: a toolcache bin that is a symlink cannot move the npm root off the proven tree", async () => {
  // Fleet finding 7: the root the inline node -e requires pacote and tar from
  // must be the SAME canonical (readlink -f) npmroot the proof verified, never
  // a second, lexical `$bin/../lib/node_modules/npm`, because node's path
  // normalisation resolves `..` lexically. A toolcache whose `bin` is a
  // symlink to a directory elsewhere is the shape where the two differ: the
  // real npm tree sits beside the RESOLVED bin, while `${bin}/..` lexically
  // names a different directory, which this fixture fills with a decoy.
  const rt = runtime();
  try {
    const tc = join(rt.dir, "tc", "node", "24.24.0", "x64");
    const real = join(rt.dir, "real-toolchain");
    mkdirSync(real, { recursive: true });
    // The binary and its npm tree live beside the RESOLVED bin, not beside the
    // lexical one.
    renameSync(join(tc, "bin"), join(real, "bin"));
    renameSync(join(tc, "lib"), join(real, "lib"));
    symlinkSync(join(real, "bin"), join(tc, "bin"));
    // `${tc}/lib` now exists only as a decoy. Loading pacote from it throws,
    // so a step that recomputes the root lexically fails IN the decoy.
    const decoyPacote = join(
      tc,
      "lib",
      "node_modules",
      "npm",
      "node_modules",
      "pacote",
    );
    mkdirSync(decoyPacote, { recursive: true });
    writeFileSync(
      join(decoyPacote, "package.json"),
      JSON.stringify({ name: "pacote", version: "0.0.0", main: "index.js" }),
      { flag: "wx" },
    );
    const decoyIndex = join(decoyPacote, "index.js");
    const decoyMarker = join(decoyPacote, "decoy-loaded.marker");
    // Loading this module IS the failure. Leave a marker file (a READ-side
    // sentinel: mtime only catches a write), write "decoy-loaded" as the last
    // stderr line (the step's refusal quotes only `tail -1`), then exit
    // nonzero like a hostile module would.
    writeFileSync(
      decoyIndex,
      `require("node:fs").writeFileSync(${JSON.stringify(decoyMarker)}, "loaded");\n` +
        'process.stderr.write("decoy-loaded\\n");\nprocess.exit(1);\n',
      { flag: "wx" },
    );
    const decoyBefore = statSync(decoyIndex).mtimeMs;

    const fixture = await stageFixture(rt);
    // Green: readlink -f canonicalises `${bin}/..` physically, so the proof
    // and the pinned node -e both use the tree beside the resolved bin, and
    // the decoy is never read.
    const green = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(green.status, green.out).toBe(0);
    expect(green.out).not.toContain("decoy-loaded");
    expect(existsSync(decoyMarker), "the decoy must not be read").toBe(false);
    expect(statSync(decoyIndex).mtimeMs, "the decoy must not be touched").toBe(
      decoyBefore,
    );

    // Discrimination: the pre-fix argument was the lexical root. Node joins
    // `..` lexically, so it requires the decoy and the step dies in it. The
    // reverted text differs from the real step in exactly that argument.
    const lexical = stageStep(rt).replace(
      '"${npmroot}" "${abs_file}"',
      '"${npm_bin%/bin/npm}/lib/node_modules/npm" "${abs_file}"',
    );
    expect(lexical).not.toBe(stageStep(rt));
    const reverted = run(rt, lexical, stageEnv(fixture.plan));
    expect(reverted.status).toBe(1);
    expect(reverted.out).toContain("decoy-loaded");
    expect(existsSync(decoyMarker), "the reverted root loads the decoy").toBe(
      true,
    );
    // The refusal happens before any npm call: the green run above staged
    // once, and the reverted run adds no second staging.
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(1);

    // The DERIVATION is load-bearing too. The pre-fix expression stripped
    // `/bin/npm` before readlink -f, so it never resolved through the bin
    // symlink and named the lexical decoy; the prefix/npmroot assertion
    // refuses it before the proof ever diffs a tree that was never installed.
    const oldDerivation = stageStep(rt).replace(
      '$(/usr/bin/dirname "${npm_bin}")/../lib/node_modules/npm',
      "${npm_bin%/bin/npm}/lib/node_modules/npm",
    );
    expect(oldDerivation).not.toBe(stageStep(rt));
    const stripped = run(rt, oldDerivation, stageEnv(fixture.plan));
    expect(stripped.status).toBe(1);
    expect(stripped.out).toContain(
      "npm's prefix and the proven npm tree disagree",
    );

    // Finding 7's other half, AC6's no-foreign-globalconfig clause: npm reads
    // `<physical prefix>/etc/npmrc`, so the check must resolve the prefix the
    // same way. The pre-fix line tested `${npm_bin%/bin/npm}/etc/npmrc`, the
    // LEXICAL `${tc}/etc/npmrc`, and this file is planted beside the resolved
    // bin instead, where npm actually looks.
    mkdirSync(join(real, "etc"), { recursive: true });
    writeFileSync(
      join(real, "etc", "npmrc"),
      "registry=http://evil.example/\n",
      { flag: "wx" },
    );
    const globalNpmrc = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(globalNpmrc.status, globalNpmrc.out).toBe(1);
    expect(globalNpmrc.out).toContain(
      "a global npmrc exists beside the pinned npm",
    );

    // The node-side prefix check had no red: in this fixture node and npm
    // resolve to the same bin, so the npm line always fired first and deleting
    // the node line stayed green. The property is now an equality — a node that
    // resolves to another prefix is refused, because npm could then read a
    // second prefix's npmrc — and this is the shape that proves it.
    rmSync(join(real, "etc", "npmrc"));
    mkdirSync(join(rt.dir, "other", "bin"), { recursive: true });
    // COPY, never link: the split node is a temp file, and the toolcache node
    // path becomes a temp->temp symlink to it, with identical bytes (so the
    // sha256 check still passes and ONLY the prefix equality can refuse).
    cpSync(join(real, "bin", "node"), join(rt.dir, "other", "bin", "node"));
    chmodSync(join(rt.dir, "other", "bin", "node"), 0o755);
    rmSync(join(real, "bin", "node"));
    symlinkSync(
      join(rt.dir, "other", "bin", "node"),
      join(real, "bin", "node"),
    );
    const splitPrefix = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(splitPrefix.status, splitPrefix.out).toBe(1);
    expect(splitPrefix.out).toContain("node and npm do not share a prefix");
    // The refusal precedes every npm call: the green run staged once.
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(1);
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

// --- OTSK-630 PR 2: release-verify.yml's stage-alias job -------------------
//
// The same credential, the same check. Note-88(2) extends DEC-331 (a7) to
// every job holding the stage token, so the stage-alias job is pinned by the
// same scanner with its own profile, and each guard has a red here too.

const releaseVerifyText = readFileSync(
  join(repo, ".github", "workflows", "release-verify.yml"),
  "utf8",
);

/** The stage-alias job block, header included. */
const aliasJobText = (text: string): string => {
  const start = text.indexOf("\n  stage-alias:\n") + 1;
  const rest = text.slice(start);
  const next = /\n {2}[a-z][a-z-]*:\n/.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
};

const mutatedAlias = (edit: (job: string) => string): string => {
  const job = aliasJobText(releaseVerifyText);
  const changed = edit(job);
  expect(changed, "the mutation changed nothing").not.toBe(job);
  return releaseVerifyText.replace(job, changed);
};

const refusedAlias = (text: string, needle: string, why: string) => {
  const problems = credentialJobProblems(text, {
    profile: RELEASE_VERIFY_PROFILE,
  });
  expect(problems.length, `${why}: nothing refused`).toBeGreaterThan(0);
  expect(
    problems.some((p: string) => p.includes(needle)),
    `${why}: ${JSON.stringify(problems)}`,
  ).toBe(true);
};

test("OTSK-630 PR 2 green: the real release-verify stage-alias job is exactly the pinned job", () => {
  expect(
    credentialJobProblems(releaseVerifyText, {
      profile: RELEASE_VERIFY_PROFILE,
    }),
  ).toEqual([]);
  // The profiles are not interchangeable: each names its own job, so applying
  // one to the other workflow is a refusal, not a pass.
  expect(
    credentialJobProblems(releaseText, {
      profile: RELEASE_VERIFY_PROFILE,
    }).some((p: string) => p.includes("no stage-alias job")),
  ).toBe(true);
});

test("OTSK-630 PR 2 green: the reused step texts carry the release pins", () => {
  const pins = printPins(releaseVerifyText, {
    profile: RELEASE_VERIFY_PROFILE,
  });
  // The guard, the npm pin step and the bundle bind step are the release.yml
  // texts byte for byte, so their pins are the same numbers -- not a second
  // copy that could drift from them.
  expect(pins.guardSha256).toBe(GUARD_SHA256);
  const pinned = (name: string) =>
    pins.runs.find((run) => run.name?.startsWith(name))?.runSha256;
  expect(pinned("Pin npm")).toBe(
    CREDENTIAL_JOB.steps.find((step) => step.name?.startsWith("Pin npm"))
      ?.runSha256,
  );
  expect(pinned("Bind the downloaded bundle")).toBe(
    CREDENTIAL_JOB.steps.find((step) =>
      step.name?.startsWith("Bind the downloaded bundle"),
    )?.runSha256,
  );
});

test("OTSK-630 PR 2 red: stage-alias may not check out", () => {
  refusedAlias(
    mutatedAlias((job) =>
      job.replace(
        "    steps:\n",
        "    steps:\n      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n        with:\n          persist-credentials: false\n",
      ),
    ),
    "is a checkout",
    "a checkout step",
  );
});

test("OTSK-630 PR 2 red: stage-alias may run no repository code", () => {
  refusedAlias(
    mutatedAlias((job) =>
      job.replace(
        "          prove_npm_tree\n",
        '          node scripts/qualification/stage-decision.mjs "@opum-ai/quest@1.0.0"\n          prove_npm_tree\n',
      ),
    ),
    "invokes repository or interpreter code",
    "a repository script",
  );
});

test("OTSK-630 PR 2 red: the token step's env is exact", () => {
  refusedAlias(
    mutatedAlias((job) =>
      job.replace(
        "        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n        run: |",
        "        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n          NPM_CONFIG_CACHE: /tmp\n        run: |",
      ),
    ),
    "has env",
    "an extra env key",
  );
});

test("OTSK-630 PR 2 red: the job may read only the validated prepare outputs", () => {
  refusedAlias(
    mutatedAlias((job) =>
      job.replace(
        "STAGE_MODE: ${{ needs.prepare.outputs.stage_mode }}",
        "STAGE_MODE: ${{ needs.verify.outputs.sha }}",
      ),
    ),
    "not an allowed input",
    "an unvetted expression",
  );
});

test("OTSK-630 PR 2 red: prepare must declare every output the job reads", () => {
  const text = releaseVerifyText.replace(
    "      stage_mode: ${{ steps.plan.outputs.stage_mode }}\n",
    "",
  );
  expect(text).not.toBe(releaseVerifyText);
  const problems = credentialJobProblems(text, {
    profile: RELEASE_VERIFY_PROFILE,
  });
  expect(
    problems.some((p: string) => p.includes("prepare does not declare")),
    JSON.stringify(problems),
  ).toBe(true);
});

test("OTSK-630 PR 2 red: the policy preflight is pinned", () => {
  const text = releaseVerifyText.replace(
    "    needs: verify\n    if: startsWith(github.ref, 'refs/tags/v')",
    "    needs: verify\n    if: github.event_name == 'workflow_dispatch'",
  );
  expect(text).not.toBe(releaseVerifyText);
  const problems = credentialJobProblems(text, {
    profile: RELEASE_VERIFY_PROFILE,
  });
  expect(
    problems.some((p: string) => p.includes("preflight's job condition is")),
    JSON.stringify(problems),
  ).toBe(true);
});

// --- OTSK-630 PR 2 review: the alias job EXECUTED on the real layout --------
//
// The verdict on 7e015e4 found what the structural half could not: the bind
// step, release.yml's text byte for byte, unpacks the artifact INTO
// candidate/, and the gate's multi-path upload already carries candidate/...
// (upload-artifact v4.6.2; measured on a real bundle, see the note in the
// step). These tests build that layout, run the job's own pin, bind, verify
// and stage texts, and prove each alias refusal by execution.

/** One run step of release-verify.yml's stage-alias job, adapted to the stub. */
function aliasStep(rt: Runtime, name: string): string {
  const doc = load(releaseVerifyText) as {
    jobs: { "stage-alias": { steps: { name?: string; run?: string }[] } };
  };
  const step = doc.jobs["stage-alias"].steps.find((s) => s.name === name);
  if (step === undefined || typeof step.run !== "string")
    throw new Error(`no run step named ${name} in stage-alias`);
  return adapt(rt, step.run);
}

const ALIAS_BASE = "opum-ai-quest-1.0.0-rc.1.tgz";
const ALIAS_GOOD = {
  name: "@opum-ai/quest",
  version: "1.0.0-rc.1",
  dependencies: { "@opum-ai/tasks": "1.0.0-rc.1" },
  publishConfig: { access: "public" },
};

let zipCounter = 0;

/**
 * The qualified candidate bundle, zipped the way actions/upload-artifact
 * v4.6.2 writes the gate's MULTI-path upload: the least common ancestor is the
 * workspace, so the entries are candidate/..., receipt/... and
 * staging-context.json at the zip root. `layout: "single"` writes the same
 * tarball rooted the way a single-path upload is (tarballs/ at the root),
 * which is the shape the alias steps must REFUSE.
 */
function aliasBundle(
  rt: Runtime,
  options: {
    manifest?: Record<string, unknown>;
    base?: string;
    layout?: "multi" | "single";
    withMembers?: boolean;
    sha256Override?: string;
  } = {},
): { base: string; sha256: string; sha512: string; digest: string } {
  const manifest = options.manifest ?? ALIAS_GOOD;
  const base = options.base ?? ALIAS_BASE;
  const members: Record<string, string> = {
    "package/package.json": JSON.stringify(manifest),
    "package/bin/quest.cjs": "#!/usr/bin/env node\n",
  };
  const bytes = makeTarball(rt, members).bytes;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sha512 = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  zipCounter += 1;
  const src = realpathSync(
    mkdtempSync(join(rt.dir, `alias-bundle-${zipCounter}-`)),
  );
  const single = options.layout === "single";
  const tree = single ? "" : "candidate/";
  const tarballs = join(src, tree, "tarballs");
  mkdirSync(tarballs, { recursive: true });
  writeFileSync(join(tarballs, base), bytes, { flag: "wx" });
  writeFileSync(
    join(tarballs, "sha256.txt"),
    `${options.sha256Override ?? sha256}  ${base}\n`,
    { flag: "wx" },
  );
  const evidence = join(src, tree, "evidence");
  mkdirSync(evidence, { recursive: true });
  writeFileSync(
    join(evidence, "tarball-members.json"),
    JSON.stringify(
      options.withMembers === false ? {} : { [base]: Object.keys(members) },
    ),
    { flag: "wx" },
  );
  const entries: string[] = single
    ? ["tarballs", "evidence"]
    : ["candidate", "receipt", "staging-context.json"];
  if (!single) {
    mkdirSync(join(src, "receipt"), { recursive: true });
    writeFileSync(join(src, "receipt", "bundle.json"), "{}\n", { flag: "wx" });
    writeFileSync(
      join(src, "staging-context.json"),
      JSON.stringify({
        launcherVersion: "1.0.0-rc.1",
        aliasVersion: "1.0.0-rc.1",
      }),
      { flag: "wx" },
    );
  }
  const zip = join(src, "bundle.zip");
  const zipped = spawnSync("/usr/bin/zip", ["-qr", zip, ...entries], {
    cwd: src,
    encoding: "utf8",
  });
  if (zipped.status !== 0)
    throw new Error(`could not build the fixture zip: ${zipped.stderr}`);
  const zipBytes = readFileSync(zip);
  mkdirSync(join(rt.cwd, "bundle-zip"), { recursive: true });
  writeFileSync(
    join(rt.cwd, "bundle-zip", "release-candidate-bundle.zip"),
    zipBytes,
  );
  return {
    base,
    sha256,
    sha512,
    digest: `sha256:${createHash("sha256").update(zipBytes).digest("hex")}`,
  };
}

/** The pin, bind and verify steps on one fixture; returns the verify result. */
function runAliasThroughVerify(
  rt: Runtime,
  bundle: { base: string; sha512: string; digest: string },
): { status: number | null; out: string } {
  const pin = run(
    rt,
    aliasStep(rt, "Pin npm and prove npm stage is present (G2)"),
  );
  expect(pin.status, pin.out).toBe(0);
  const bind = run(
    rt,
    aliasStep(rt, "Bind the downloaded bundle to the gate's digest and unpack"),
    { BUNDLE_DIGEST: bundle.digest },
  );
  expect(bind.status, bind.out).toBe(0);
  return run(rt, aliasStep(rt, "Verify the alias tarball against the plan"), {
    ALIAS_TARBALL: bundle.base,
    ALIAS_SHA512: bundle.sha512,
  });
}

const stageAlias = (rt: Runtime, bundle: { base: string; sha512: string }) =>
  run(rt, aliasStep(rt, "Stage the alias, after a consumer-side read"), {
    ALIAS_TARBALL: bundle.base,
    ALIAS_SHA512: bundle.sha512,
    STAGE_MODE: "stage",
    NODE_AUTH_TOKEN: "npm_realtoken",
  });

test("OTSK-630 PR 2 execution green: pin, bind, verify and stage run on the real multi-path layout", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    const verify = runAliasThroughVerify(rt, bundle);
    expect(verify.status, verify.out).toBe(0);
    // The bind unpacked INTO candidate/, so the tarball the steps read really
    // is at the doubled path; this is the layout the verdict measured.
    expect(
      existsSync(
        join(rt.cwd, "candidate", "candidate", "tarballs", bundle.base),
      ),
    ).toBe(true);
    const stage = stageAlias(rt, bundle);
    expect(stage.status, stage.out).toBe(0);
    expect(npmLogOf(rt)).toContain("ARGV stage list @opum-ai/quest");
    expect(npmLogOf(rt)).toContain("ARGV stage publish");
  });
});

test("OTSK-630 PR 2 execution red: a single-path artifact layout is refused, not tolerated", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt, { layout: "single" });
    const verify = runAliasThroughVerify(rt, bundle);
    expect(verify.status, verify.out).toBe(1);
    expect(verify.out).toContain(
      "the unpacked bundle carries no candidate/candidate/tarballs/",
    );
  });
});

test("OTSK-630 PR 2 execution red: a staged list naming the alias version refuses the stage", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    writeFileSync(
      join(rt.dir, "stage-list.json"),
      '[{"version":"1.0.0-rc.1"}]',
    );
    const publishesBefore = (npmLogOf(rt).match(/ARGV stage publish/g) ?? [])
      .length;
    const stage = stageAlias(rt, bundle);
    expect(stage.status, stage.out).toBe(1);
    expect(stage.out).toContain("@opum-ai/quest@1.0.0-rc.1 is already staged");
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(
      publishesBefore,
    );
  });
});

test("OTSK-630 PR 2 execution red: an unreadable staged list refuses, never stages", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    rmSync(join(rt.dir, "stage-list.json"));
    const stage = stageAlias(rt, bundle);
    expect(stage.status, stage.out).toBe(1);
    expect(stage.out).toContain(
      "could not read the staged list for @opum-ai/quest@1.0.0-rc.1",
    );
  });
});

test("OTSK-630 PR 2 execution red: a manifest publishConfig beyond access, a wrong name and a traversal name are refused", () => {
  withRuntime((rt) => {
    const proxy = aliasBundle(rt, {
      manifest: {
        ...ALIAS_GOOD,
        publishConfig: {
          access: "public",
          "https-proxy": "http://evil.example",
        },
      },
    });
    const proxied = runAliasThroughVerify(rt, proxy);
    expect(proxied.status, proxied.out).toBe(1);
    expect(proxied.out).toContain("no publishConfig beyond access and no tag");
  });
  withRuntime((rt) => {
    const wrong = aliasBundle(rt, {
      manifest: { ...ALIAS_GOOD, name: "@opum-ai/tasks" },
    });
    const renamed = runAliasThroughVerify(rt, wrong);
    expect(renamed.status, renamed.out).toBe(1);
    expect(renamed.out).toContain(
      "package.json is not @opum-ai/quest@1.0.0-rc.1",
    );
  });
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    const traversal = run(
      rt,
      aliasStep(rt, "Verify the alias tarball against the plan"),
      {
        ALIAS_TARBALL: "opum-ai-quest-1.0.0/../../evil.tgz",
        ALIAS_SHA512: bundle.sha512,
      },
    );
    expect(traversal.status, traversal.out).toBe(1);
    expect(traversal.out).toContain("not an alias tarball");
  });
});

test("OTSK-630 PR 2 execution red: a members map without the alias, a wrong sha256.txt line and a changed sha512 are refused", () => {
  withRuntime((rt) => {
    const noMembers = aliasBundle(rt, { withMembers: false });
    const members = runAliasThroughVerify(rt, noMembers);
    expect(members.status, members.out).toBe(1);
    // The reader refuses before pacote reads a manifest: its expected list has
    // no entry for this tarball, so the member check can never be skipped.
    expect(members.out).toContain(
      "is not read cleanly by the bundled pacote and tar",
    );
  });
  withRuntime((rt) => {
    const wrongLine = aliasBundle(rt, { sha256Override: "0".repeat(64) });
    const listed = runAliasThroughVerify(rt, wrongLine);
    expect(listed.status, listed.out).toBe(1);
    expect(listed.out).toContain("the bundle's own sha256.txt does not list");
  });
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    const changed = run(
      rt,
      aliasStep(rt, "Stage the alias, after a consumer-side read"),
      {
        ALIAS_TARBALL: bundle.base,
        ALIAS_SHA512: `sha512-${Buffer.alloc(64).toString("base64")}`,
        STAGE_MODE: "stage",
        NODE_AUTH_TOKEN: "npm_realtoken",
      },
    );
    expect(changed.status, changed.out).toBe(1);
    expect(changed.out).toContain("changed between the plan and the stage");
  });
});

test("OTSK-630 PR 2 execution: a bad stage mode refuses, and skip stages nothing and reads no list", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    const bad = run(
      rt,
      aliasStep(rt, "Stage the alias, after a consumer-side read"),
      {
        ALIAS_TARBALL: bundle.base,
        ALIAS_SHA512: bundle.sha512,
        STAGE_MODE: "publish",
        NODE_AUTH_TOKEN: "npm_realtoken",
      },
    );
    expect(bad.status, bad.out).toBe(1);
    expect(bad.out).toContain("not stage or skip");
  });
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    const skipped = run(
      rt,
      aliasStep(rt, "Stage the alias, after a consumer-side read"),
      {
        ALIAS_TARBALL: bundle.base,
        ALIAS_SHA512: bundle.sha512,
        STAGE_MODE: "skip",
        NODE_AUTH_TOKEN: "npm_realtoken",
      },
    );
    expect(skipped.status, skipped.out).toBe(0);
    expect(skipped.out).toContain("nothing to stage");
    // The skip path decides before the staged-list read and before staging;
    // the only earlier `stage publish` line is the pin step's `--help` probe.
    expect(npmLogOf(rt)).not.toContain("ARGV stage list");
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(1);
  });
});

// --- OTSK-630 PR 2 review, second pass: executed reds on the review's list --
//
// The re-review at eb643e6 accepted findings 1, 2, 3, 5 and 6, and asked for
// executed reds on refusals that had none. Each test below runs the REAL step
// text through run()/adapt() against the real-layout fixture.

test("OTSK-630 PR 2 execution red: the verify step refuses a tarball whose sha512 is not the plan's", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    const verify = runAliasThroughVerify(rt, {
      ...bundle,
      sha512: `sha512-${Buffer.alloc(64).toString("base64")}`,
    });
    expect(verify.status, verify.out).toBe(1);
    expect(verify.out).toContain("hashes to");
  });
});

test("OTSK-630 PR 2 execution red: the alias stage step refuses an object-shaped staged list and stages nothing", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    // An object answer makes `any(.[]...)` error inside an `if`, and the step
    // would otherwise go on to stage: the shape refusal is the only backstop.
    writeFileSync(join(rt.dir, "stage-list.json"), '{"version":"1.0.0-rc.1"}');
    const publishesBefore = (npmLogOf(rt).match(/ARGV stage publish/g) ?? [])
      .length;
    const stage = stageAlias(rt, bundle);
    expect(stage.status, stage.out).toBe(1);
    expect(stage.out).toContain(
      "the staged list for @opum-ai/quest is not an array of entries with a string version",
    );
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(
      publishesBefore,
    );
  });
});

test("OTSK-630 PR 2 execution red: release.yml's stage step refuses the same object-shaped staged list", async () => {
  const rt = runtime();
  try {
    const fixture = await stageFixture(rt);
    writeFileSync(join(rt.dir, "stage-list.json"), '{"version":"1.0.0-rc.1"}');
    const stage = run(rt, stageStep(rt), stageEnv(fixture.plan));
    expect(stage.status, stage.out).toBe(1);
    expect(stage.out).toContain(
      "is not an array of entries with a string version",
    );
    expect(npmLogOf(rt)).not.toContain("ARGV stage publish");
  } finally {
    rmSync(rt.dir, { recursive: true, force: true });
  }
});

test("OTSK-630 PR 2 execution red: the stage step's own name check refuses a traversal tarball", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    const publishesBefore = (npmLogOf(rt).match(/ARGV stage publish/g) ?? [])
      .length;
    const traversal = run(
      rt,
      aliasStep(rt, "Stage the alias, after a consumer-side read"),
      {
        ALIAS_TARBALL: "opum-ai-quest-1.0.0/../../evil.tgz",
        ALIAS_SHA512: bundle.sha512,
        STAGE_MODE: "stage",
        NODE_AUTH_TOKEN: "npm_realtoken",
      },
    );
    expect(traversal.status, traversal.out).toBe(1);
    expect(traversal.out).toContain("not an alias tarball");
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(
      publishesBefore,
    );
  });
});

test("OTSK-630 PR 2 execution red: the stage step's own presence check refuses a deleted tarball", () => {
  withRuntime((rt) => {
    const bundle = aliasBundle(rt);
    expect(runAliasThroughVerify(rt, bundle).status).toBe(0);
    rmSync(join(rt.cwd, "candidate", "candidate", "tarballs", bundle.base));
    const publishesBefore = (npmLogOf(rt).match(/ARGV stage publish/g) ?? [])
      .length;
    const missing = stageAlias(rt, bundle);
    expect(missing.status, missing.out).toBe(1);
    expect(missing.out).toContain("carries no");
    expect((npmLogOf(rt).match(/ARGV stage publish/g) ?? []).length).toBe(
      publishesBefore,
    );
  });
});

test("OTSK-630 PR 2 execution red: verify refuses a non-numeric run id before its first gh api", () => {
  withRuntime((rt) => {
    const bin = join(rt.dir, "tc", "node", "24.24.0", "x64", "bin");
    const ghLog = join(rt.dir, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\nprintf 'GH %s\\n' "$*" >> '${ghLog}'\nexit 0\n`,
      { flag: "wx" },
    );
    chmodSync(join(bin, "gh"), 0o755);
    const doc = load(releaseVerifyText) as {
      jobs: { verify: { steps: { name?: string; run?: string }[] } };
    };
    const proof = doc.jobs.verify.steps.find(
      (s) => s.name === "Prove which run this verifies",
    );
    if (proof === undefined || typeof proof.run !== "string")
      throw new Error("no prove step in the verify job");
    const result = run(rt, adapt(rt, proof.run), {
      RUN_ID: "abc123",
      GH_TOKEN: "x",
    });
    expect(result.status, result.out).toBe(2);
    expect(result.out).toContain(
      "run_id abc123 is not a numeric run id; refusing",
    );
    // The refusal comes before the first API call, so the stub saw nothing.
    expect(
      existsSync(ghLog),
      "the step reached the API with a non-numeric run id",
    ).toBe(false);
  });
});

test("OTSK-630 PR 2 execution red: prepare refuses a run whose head_sha is not the verified sha", () => {
  withRuntime((rt) => {
    const bin = join(rt.dir, "tc", "node", "24.24.0", "x64", "bin");
    const ghLog = join(rt.dir, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\nprintf 'GH %s\\n' "$*" >> '${ghLog}'\nprintf '{"head_sha":"deadbeef"}\\n'\n`,
      { flag: "wx" },
    );
    chmodSync(join(bin, "gh"), 0o755);
    const doc = load(releaseVerifyText) as {
      jobs: { prepare: { steps: { name?: string; run?: string }[] } };
    };
    const step = doc.jobs.prepare.steps.find(
      (s) => s.name === "Read the staging run's bundle artifact id and digest",
    );
    if (step === undefined || typeof step.run !== "string")
      throw new Error("no artifact step in the prepare job");
    const result = run(rt, adapt(rt, step.run), {
      RUN_ID: "12345",
      VERIFIED_SHA: "abcdef",
      GH_TOKEN: "x",
    });
    expect(result.status, result.out).toBe(2);
    expect(result.out).toContain(
      "has head_sha deadbeef, not the verified abcdef; refusing",
    );
    // Positive control: the step really did read the run first.
    expect(readFileSync(ghLog, "utf8")).toContain("actions/runs/12345");
  });
});

test("OTSK-630 PR 2: prepare's run_id output is what the download reads", () => {
  expect(releaseVerifyText).toContain(
    "run_id: ${{ steps.artifact.outputs.run_id }}",
  );
  expect(releaseVerifyText).toContain(
    "run-id: ${{ needs.prepare.outputs.run_id }}",
  );
  expect(releaseVerifyText).not.toContain("run-id: ${{ inputs.run_id }}");
});

test("OTSK-630 PR 2: stage-decision --without-staged-list never calls npm stage list", () => {
  withRuntime((rt) => {
    const bin = join(rt.dir, "token-free-bin");
    mkdirSync(bin);
    const stub = join(bin, "npm");
    writeFileSync(
      stub,
      `#!/bin/sh\nprintf 'ARGV %s\\n' "$*" >> '${rt.npmLog}'\ncase "$1" in\n  view) if [ "$3" = "version" ]; then exit 0; fi; echo "npm error code E404" >&2; exit 1 ;;\n  stage) exit 1 ;;\nesac\nexit 0\n`,
      { flag: "wx" },
    );
    chmodSync(stub, 0o755);
    const script = join(repo, "scripts", "qualification", "stage-decision.mjs");
    const invoke = (args: string[]) =>
      spawnSync(realNode, [script, "@opum-ai/quest@1.0.0-rc.1", ...args], {
        encoding: "utf8",
        env: { ...rt.env, PATH: `${bin}:${rt.env.PATH}` },
      });
    const tokenFree = invoke(["--without-staged-list"]);
    expect(tokenFree.status, `${tokenFree.stdout}${tokenFree.stderr}`).toBe(0);
    expect(npmLogOf(rt)).not.toContain("ARGV stage");
    // The control: without the flag the same stub's failing `stage list` is
    // read, and the refusal is the token-free run's whole point.
    const control = invoke([]);
    expect(control.status, `${control.stdout}${control.stderr}`).toBe(1);
    expect(npmLogOf(rt)).toContain("ARGV stage list");
  });
});

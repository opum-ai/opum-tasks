import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ICON_MISSING_CODE,
  TYPECHECK_PROBE_FILE,
  TYPECHECK_PROBE_TEST_FILE,
  modValidateGateProblems,
  modValidateProblems,
  typecheckProbeFinding,
} from "../scripts/mod-validate-report.mjs";

/**
 * OTSK-451 (opum-doc rulings 2026-12-20 Q1 A / Q2 B, recorded in DEC-343):
 * `claude plugin validate --strict --json` is the mod's typecheck in CI, its
 * report is judged here with ICON_MISSING the one allowed finding, and two
 * planted TypeScript probes (hooks/ .ts and tests/ .test.tsx) prove the
 * typecheck actually ran -- a report with zero TypeScript files checked, or
 * with either probe not reported, fails instead of passing by absence.
 */

const repo = join(import.meta.dir, "..");

const entry = (
  file: string,
  warnings: Array<{ path?: string; message: string }> = [],
) => ({ file, type: "hooks", errors: [], warnings, notes: [], modules: [] });

const CLEAN_MAIN = {
  success: true,
  strict: true,
  manifest: { errors: [], warnings: [] },
  contents: [entry("/stage/hooks/hooks.json")],
  directory: {
    findings: [
      {
        code: "ICON_MISSING",
        severity: "warning",
        message: "No icon found in the plugin.",
      },
    ],
  },
};

const PROBE_DIAGNOSTIC = [
  {
    path: "line 1, column 7",
    message: "error TS2322: Type 'string' is not assignable to type 'number'.",
  },
];

const PROBE_OK = {
  success: false,
  strict: true,
  manifest: { errors: [], warnings: [] },
  contents: [
    entry(`/stage/hooks/${TYPECHECK_PROBE_FILE}`, PROBE_DIAGNOSTIC),
    entry(`/stage/tests/${TYPECHECK_PROBE_TEST_FILE}`, PROBE_DIAGNOSTIC),
  ],
  directory: { findings: [] },
};

// A validator that checks only hooks/ (or only .ts files): the hooks probe is
// reported, the tests probe is not.
const PROBE_HOOKS_ONLY = {
  ...PROBE_OK,
  contents: [entry(`/stage/hooks/${TYPECHECK_PROBE_FILE}`, PROBE_DIAGNOSTIC)],
};

// A validator that checks only tests/: the reverse.
const PROBE_TESTS_ONLY = {
  ...PROBE_OK,
  contents: [
    entry(`/stage/tests/${TYPECHECK_PROBE_TEST_FILE}`, PROBE_DIAGNOSTIC),
  ],
};

const PROBE_ZERO_TS = {
  success: true,
  strict: true,
  manifest: { errors: [], warnings: [] },
  contents: [entry("/stage/hooks/hooks.json")],
  directory: { findings: [] },
};

test("Q2 B: a clean report passes, and ICON_MISSING is the one directory finding allowed, by exact code only", () => {
  expect(ICON_MISSING_CODE).toBe("ICON_MISSING");
  expect(modValidateProblems(CLEAN_MAIN)).toEqual([]);

  // Exact code only: another code that merely looks icon-related fails.
  const otherIcon = {
    ...CLEAN_MAIN,
    directory: {
      findings: [
        { code: "ICON_MISSING", severity: "warning", message: "allowed" },
        {
          code: "ICON_MISSING_V2",
          severity: "warning",
          message: "not allowed",
        },
      ],
    },
  };
  const problems = modValidateProblems(otherIcon);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("ICON_MISSING_V2");

  // README_MISSING is a real finding and still fails.
  const readme = {
    ...CLEAN_MAIN,
    directory: {
      findings: [
        {
          code: "README_MISSING",
          severity: "error",
          message: "This plugin has no README.md.",
        },
      ],
    },
  };
  expect(modValidateProblems(readme).join("\n")).toContain("README_MISSING");
});

test("any manifest or content finding fails, and an unexplained success=false fails closed", () => {
  const manifest = {
    ...CLEAN_MAIN,
    success: false,
    manifest: {
      errors: [{ path: "file", message: "bad manifest field", code: null }],
      warnings: [],
    },
  };
  expect(modValidateProblems(manifest).join("\n")).toContain(
    "bad manifest field",
  );

  const typed = {
    ...CLEAN_MAIN,
    success: false,
    contents: [
      entry("/stage/hooks/register.tsx", [
        { path: "line 1, column 1", message: "error TS2322: wrong type" },
      ]),
    ],
  };
  expect(modValidateProblems(typed).join("\n")).toContain("error TS2322");

  const unexplained = { ...CLEAN_MAIN, success: false };
  expect(modValidateProblems(unexplained).join("\n")).toContain(
    "success=false",
  );

  expect(modValidateProblems(null).join("\n")).toContain("no JSON report");
});

test("Q1 (3): the planted-probe finding proves the typecheck ran only when BOTH probes come back as TS diagnostics", () => {
  const both = [TYPECHECK_PROBE_FILE, TYPECHECK_PROBE_TEST_FILE];
  expect(typecheckProbeFinding(PROBE_OK)).toEqual({
    ran: true,
    diagnostics: 2,
    probeDiagnostics: 2,
    missing: [],
  });

  // Zero TypeScript files checked: the fixture the job must fail on.
  expect(typecheckProbeFinding(PROBE_ZERO_TS)).toEqual({
    ran: false,
    diagnostics: 0,
    probeDiagnostics: 0,
    missing: both,
  });

  // A validator that checks only hooks/ (or only .ts files) fails: the tests
  // probe is missing from the report.
  expect(typecheckProbeFinding(PROBE_HOOKS_ONLY)).toEqual({
    ran: false,
    diagnostics: 1,
    probeDiagnostics: 1,
    missing: [TYPECHECK_PROBE_TEST_FILE],
  });

  // A validator that checks only tests/ fails: the hooks probe is missing.
  expect(typecheckProbeFinding(PROBE_TESTS_ONLY)).toEqual({
    ran: false,
    diagnostics: 1,
    probeDiagnostics: 1,
    missing: [TYPECHECK_PROBE_FILE],
  });

  // A TS diagnostic for a different file does not prove the probes were checked.
  const elsewhere = {
    ...PROBE_OK,
    contents: [
      entry("/stage/hooks/register.tsx", [
        { message: "error TS2322: wrong type" },
      ]),
    ],
  };
  expect(typecheckProbeFinding(elsewhere)).toEqual({
    ran: false,
    diagnostics: 1,
    probeDiagnostics: 0,
    missing: both,
  });

  expect(typecheckProbeFinding(null)).toEqual({
    ran: false,
    diagnostics: 0,
    probeDiagnostics: 0,
    missing: both,
  });
});

test("the gate passes both ways: clean report plus both live probes passes; zero TS files checked or one probe missing fails", () => {
  expect(
    modValidateGateProblems({ report: CLEAN_MAIN, probeReport: PROBE_OK }),
  ).toEqual([]);

  const zero = modValidateGateProblems({
    report: CLEAN_MAIN,
    probeReport: PROBE_ZERO_TS,
  });
  expect(zero).toHaveLength(1);
  expect(zero[0]).toContain("zero TypeScript files checked");

  // The allowed ICON_MISSING finding does not hide a failing probe.
  const zeroWithIcon = modValidateGateProblems({
    report: CLEAN_MAIN,
    probeReport: PROBE_ZERO_TS,
  });
  expect(zeroWithIcon.join("\n")).toContain("zero TypeScript files checked");

  // A validator that checks only hooks/ or only tests/ fails by name.
  const hooksOnly = modValidateGateProblems({
    report: CLEAN_MAIN,
    probeReport: PROBE_HOOKS_ONLY,
  });
  expect(hooksOnly).toHaveLength(1);
  expect(hooksOnly[0]).toContain("no TS diagnostic for planted");
  expect(hooksOnly[0]).toContain(TYPECHECK_PROBE_TEST_FILE);
  const testsOnly = modValidateGateProblems({
    report: CLEAN_MAIN,
    probeReport: PROBE_TESTS_ONLY,
  });
  expect(testsOnly).toHaveLength(1);
  expect(testsOnly[0]).toContain(TYPECHECK_PROBE_FILE);
});

test("mod-test stages README.md, judges validate --strict --json and plants both probes before claude plugin test", async () => {
  const modTest = await readFile(join(repo, "scripts", "mod-test.mjs"), "utf8");
  expect(modTest).toContain('const SHIPPED_FILES = ["README.md"]');
  expect(modTest).toContain("modValidateGateProblems");
  expect(modTest).toContain('"plugin",');
  expect(modTest).toContain('"--strict",');
  expect(modTest).toContain('"--json",');
  expect(modTest).toContain("const MINIMUM_CLAUDE = MOD_CLAUDE_VERSION");
  // Both probes are written and removed before the plugin test step.
  const hooksProbe = modTest.indexOf("TYPECHECK_PROBE_SOURCE");
  const testsProbe = modTest.indexOf("TYPECHECK_PROBE_TEST_SOURCE");
  const probeRemove = modTest.indexOf("rm(file, { force: true })");
  const pluginTest = modTest.indexOf('step("claude plugin test"');
  expect(hooksProbe).toBeGreaterThan(-1);
  expect(testsProbe).toBeGreaterThan(hooksProbe);
  expect(probeRemove).toBeGreaterThan(testsProbe);
  expect(pluginTest).toBeGreaterThan(probeRemove);
  expect(
    modTest.indexOf('join(staged, "tests", TYPECHECK_PROBE_TEST_FILE)'),
  ).toBeGreaterThan(-1);
});

test("Q1 A: the CI pin is Claude Code 2.1.358, written in ONE place (scripts/mod-claude-version.mjs) with the recorded linux-x64 sha256 beside it, and the workflow installs from it and refuses an unrecorded pin before prepublish", async () => {
  const workflow = await readFile(
    join(repo, ".github", "workflows", "prepublication-qualification.yml"),
    "utf8",
  );
  const pin = await readFile(
    join(repo, "scripts", "mod-claude-version.mjs"),
    "utf8",
  );
  // The one place carries the version and the recorded hash; the workflow
  // names no version of its own and reads both from it.
  expect(pin).toContain("[2, 1, 358]");
  expect(pin).toContain("MOD_CLAUDE_VERSION_STRING");
  expect(pin).toContain(
    "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399",
  );
  expect(workflow).toContain('from "./scripts/mod-claude-version.mjs"');
  expect(workflow).not.toContain("@anthropic-ai/claude-code@2.1.");
  expect(workflow).not.toContain(
    "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399",
  );
  // A pinned version with no recorded sha256 is refused unrun, not skipped:
  // the hash step fails closed until the version's hash is recorded.
  expect(workflow).toContain("no recorded sha256 for the pinned version");
  expect(workflow).toContain("sha256sum");
  expect(workflow).toContain(
    "Prove the installed Claude Code binary is the pinned sha256",
  );
  // OTSK-451 review B1: a mismatch names only the path and the two hashes; it
  // never executes the rejected binary.
  expect(workflow).not.toContain("$(claude --version)");
  expect(workflow).toContain(
    "installed claude binary ${binary} sha256 ${actual} does not match the recorded pin ${expected}; refusing",
  );
  // Review note 4: no self-update during the job.
  expect(workflow).toContain('DISABLE_AUTOUPDATER: "1"');
  // Review note 5: the sha256 proof precedes prepublish (and so the mod gate).
  const hashStep = workflow.indexOf(
    "Prove the installed Claude Code binary is the pinned sha256",
  );
  const prepublishStep = workflow.indexOf(
    "bun scripts/qualification/prepublish.mjs",
  );
  expect(hashStep).toBeGreaterThan(-1);
  expect(prepublishStep).toBeGreaterThan(hashStep);

  const prepublish = await readFile(
    join(repo, "scripts", "qualification", "prepublish.mjs"),
    "utf8",
  );
  expect(prepublish).toContain('command("mod", BUN, ["run", "test:mod"])');
});

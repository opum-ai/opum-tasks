import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import {
  ICON_MISSING_CODE,
  TYPECHECK_PROBE_FILE,
  TYPECHECK_PROBE_TEST_FILE,
  modValidateGateProblems,
  modValidateProblems,
  noDeclarationTypecheckLine,
  typecheckProbeFinding,
} from "../scripts/mod-validate-report.mjs";
import {
  MOD_CLAUDE_LINUX_X64_SHA256,
  MOD_CLAUDE_VERSION,
} from "../scripts/mod-claude-version.mjs";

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

// A probe run that names BOTH probes but with no `error TS####` diagnostic:
// a warning is not a TypeScript error, so it cannot prove the typecheck ran.
const PROBE_NO_TS_ERROR = {
  ...PROBE_OK,
  contents: [
    entry(`/stage/hooks/${TYPECHECK_PROBE_FILE}`, [
      {
        path: "line 1, column 7",
        message:
          "warning TS6133: 'probe' is declared but its value is never read.",
      },
    ]),
    entry(`/stage/tests/${TYPECHECK_PROBE_TEST_FILE}`, [
      {
        path: "line 1, column 7",
        message:
          "warning TS6133: 'probe' is declared but its value is never read.",
      },
    ]),
  ],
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

  // One fixture per finding kind: a manifest WARNING fails like an error.
  const manifestWarning = {
    ...CLEAN_MAIN,
    manifest: {
      errors: [],
      warnings: [{ path: "file", message: "an advisory about the manifest" }],
    },
  };
  expect(modValidateProblems(manifestWarning).join("\n")).toContain(
    "manifest warning",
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

  // ... and a content WARNING fails too.
  const typedWarning = {
    ...CLEAN_MAIN,
    contents: [
      entry("/stage/hooks/register.tsx", [
        {
          path: "line 1, column 1",
          message: "warning TS6133: 'unused' is declared but never read",
        },
      ]),
    ],
  };
  expect(modValidateProblems(typedWarning).join("\n")).toContain(
    "register.tsx warning",
  );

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

  // Both probes named but with warnings, not `error TS` diagnostics: the
  // proof does not fire on a message that is not a TypeScript error.
  expect(typecheckProbeFinding(PROBE_NO_TS_ERROR)).toEqual({
    ran: false,
    diagnostics: 0,
    probeDiagnostics: 0,
    missing: both,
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

  // Probes reported with no `error TS` diagnostic fail like zero TS files.
  const noTsError = modValidateGateProblems({
    report: CLEAN_MAIN,
    probeReport: PROBE_NO_TS_ERROR,
  });
  expect(noTsError).toHaveLength(1);
  expect(noTsError[0]).toContain("zero TypeScript files checked");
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
  // The floor message is about this gate, not about every mod's users.
  expect(modTest).toContain("This gate needs Claude Code");
  expect(modTest).not.toContain("Mods need Claude Code");
  // The closing line's no-declaration wording comes from the ONE function the
  // script and this suite share, feeding the variable the closing line names.
  expect(modTest).toContain("typecheck = noDeclarationTypecheckLine(");
  expect(modTest).toContain("The mod validates and its tests pass. Typecheck:");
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
  // The mismatch step fails the job: `exit 1` right after the refusal line,
  // before the step's own success echo -- never a skip to the next step.
  const mismatch = workflow.indexOf("does not match the recorded pin");
  const mismatchExit = workflow.indexOf("exit 1", mismatch);
  const matchEcho = workflow.indexOf("matches the recorded pin");
  expect(mismatch).toBeGreaterThan(-1);
  expect(mismatchExit).toBeGreaterThan(mismatch);
  expect(mismatchExit).toBeLessThan(matchEcho);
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

test("the closing line with no declaration names the validator and the version whose declaration it used; NOT TYPECHECKED only when neither check came back clean", () => {
  // The exact closing line scripts/mod-test.mjs prints when no declaration
  // for the running Claude Code exists on the machine.
  expect(noDeclarationTypecheckLine("2.1.358", 0)).toBe(
    'checked by "claude plugin validate" 2.1.358; the extra local tsc step did not run (no declaration on this machine)',
  );
  expect(
    `The mod validates and its tests pass. Typecheck: ${noDeclarationTypecheckLine("2.1.358", 0)}.`,
  ).toBe(
    'The mod validates and its tests pass. Typecheck: checked by "claude plugin validate" 2.1.358; the extra local tsc step did not run (no declaration on this machine).',
  );
  // The version is interpolated, not hardcoded to the pin.
  expect(noDeclarationTypecheckLine("2.1.353", 0)).toContain("2.1.353");
  // "NOT TYPECHECKED" is reserved for validation problems: the validator did
  // not come back clean, and the local tsc could not run either.
  expect(noDeclarationTypecheckLine("2.1.358", 1)).toBe("NOT TYPECHECKED");
  expect(noDeclarationTypecheckLine("2.1.358", 2)).toBe("NOT TYPECHECKED");
});

test("the pinned Claude Code has a recorded linux-x64 fingerprint of 64 hex digits", () => {
  const pinned = MOD_CLAUDE_VERSION.join(".");
  const recorded = Object.entries(MOD_CLAUDE_LINUX_X64_SHA256).find(
    ([version]) => version === pinned,
  )?.[1];
  expect(
    recorded,
    `the pinned version ${pinned} has no recorded fingerprint in scripts/mod-claude-version.mjs`,
  ).toBeDefined();
  expect(recorded).toMatch(/^[0-9a-f]{64}$/);
});

// The fake claude is a POSIX shell script; on Windows the real gate is
// exercised by the workflow's own linux job instead.
const NODE = Bun.which("node") ?? "node";
const posix = process.platform !== "win32";

test.skipIf(!posix)(
  "a run of scripts/mod-test.mjs with a fake claude whose validate prints no JSON exits 1",
  async () => {
    const dir = await realpath(
      await mkdtemp(join(tmpdir(), "otsk451-fake-claude-")),
    );
    try {
      const fake = join(dir, "claude");
      await writeFile(
        fake,
        `#!/bin/sh
# The right version answers --version, a validator prints no parseable JSON
# (the report the gate must judge and fail on), and the plugin test passes --
# so an exit 1 here is the report's failing, not the tools'.
case "$1" in
  --version) echo "2.1.358 (Claude Code)"; exit 0 ;;
  plugin)
    if [ "$2" = "validate" ]; then
      echo "not JSON at all"
      exit 0
    fi
    exit 0
    ;;
esac
exit 0
`,
      );
      await chmod(fake, 0o755);
      const result = spawnSync(NODE, [join(repo, "scripts", "mod-test.mjs")], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        },
        timeout: 120_000,
      });
      const out = (result.stdout ?? "") + (result.stderr ?? "");
      expect(result.error, out).toBeUndefined();
      expect(result.status, out).toBe(1);
      // The run reached the fake claude and judged its report.
      expect(out).toContain("Claude Code: 2.1.358 (Claude Code)");
      expect(out).toContain(
        "claude plugin validate --json printed no parseable JSON",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000,
);

import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ICON_MISSING_CODE,
  TYPECHECK_PROBE_FILE,
  modValidateGateProblems,
  modValidateProblems,
  typecheckProbeFinding,
} from "../scripts/mod-validate-report.mjs";

/**
 * OTSK-451 (opum-doc rulings 2026-12-20 Q1 A / Q2 B, recorded in DEC-343):
 * `claude plugin validate --strict --json` is the mod's typecheck in CI, its
 * report is judged here with ICON_MISSING the one allowed finding, and a
 * planted TypeScript probe proves the typecheck actually ran -- a report with
 * zero TypeScript files checked fails instead of passing by absence.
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

const PROBE_OK = {
  success: false,
  strict: true,
  manifest: { errors: [], warnings: [] },
  contents: [
    entry(`/stage/hooks/${TYPECHECK_PROBE_FILE}`, [
      {
        path: "line 1, column 7",
        message:
          "error TS2322: Type 'string' is not assignable to type 'number'.",
      },
    ]),
  ],
  directory: { findings: [] },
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

test("Q1 (3): the planted-probe finding proves the typecheck ran only when a TS diagnostic names the probe", () => {
  expect(typecheckProbeFinding(PROBE_OK)).toEqual({
    ran: true,
    diagnostics: 1,
    probeDiagnostics: 1,
  });

  // Zero TypeScript files checked: the fixture the job must fail on.
  expect(typecheckProbeFinding(PROBE_ZERO_TS)).toEqual({
    ran: false,
    diagnostics: 0,
    probeDiagnostics: 0,
  });

  // A TS diagnostic for a different file does not prove the probe was checked.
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
  });

  expect(typecheckProbeFinding(null)).toEqual({
    ran: false,
    diagnostics: 0,
    probeDiagnostics: 0,
  });
});

test("the gate passes both ways: clean report plus live probe passes; zero TS files checked fails", () => {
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
});

test("mod-test stages README.md, judges validate --strict --json and plants the probe before claude plugin test", async () => {
  const modTest = await readFile(join(repo, "scripts", "mod-test.mjs"), "utf8");
  expect(modTest).toContain('const SHIPPED_FILES = ["README.md"]');
  expect(modTest).toContain("modValidateGateProblems");
  expect(modTest).toContain('"plugin",');
  expect(modTest).toContain('"--strict",');
  expect(modTest).toContain('"--json",');
  // The probe write and removal sit before the plugin test step.
  const probeWrite = modTest.indexOf("TYPECHECK_PROBE_SOURCE");
  const probeRemove = modTest.indexOf("rm(probeFile");
  const pluginTest = modTest.indexOf('step("claude plugin test"');
  expect(probeWrite).toBeGreaterThan(-1);
  expect(probeRemove).toBeGreaterThan(probeWrite);
  expect(pluginTest).toBeGreaterThan(probeRemove);
});

test("Q1 A: the CI pin is Claude Code 2.1.353 with the linux-x64 binary sha256 recorded and asserted; the mod gate runs in source-gates", async () => {
  const workflow = await readFile(
    join(repo, ".github", "workflows", "prepublication-qualification.yml"),
    "utf8",
  );
  expect(workflow).toContain(
    "npm install --global @anthropic-ai/claude-code@2.1.353",
  );
  expect(workflow).not.toContain("@anthropic-ai/claude-code@2.1.287");
  expect(workflow).toContain(
    "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399",
  );
  expect(workflow).toContain("sha256sum");
  expect(workflow).toContain(
    "Prove the installed Claude Code binary is the pinned sha256",
  );

  const prepublish = await readFile(
    join(repo, "scripts", "qualification", "prepublish.mjs"),
    "utf8",
  );
  expect(prepublish).toContain('command("mod", BUN, ["run", "test:mod"])');
});

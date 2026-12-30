// OTSK-451: pure reading of `claude plugin validate --strict --json` for
// scripts/mod-test.mjs.
//
// The validator's TypeScript diagnostics are the mod's typecheck in CI
// (opum-doc ruling 2026-12-20 Q1 A, recorded in DEC-343): with the pinned
// Claude Code bumped to a measured current version, the source-gates mod gate
// runs `bun run test:mod`, and `claude plugin validate --strict` typechecks
// the hooks module and the mod's tests with the engine's own types. Its JSON
// report is judged HERE rather than by the exit code alone, so:
//
// - every manifest error/warning, content error/warning and directory finding
//   fails, EXCEPT the single ICON_MISSING finding the Q2 B ruling allows by
//   that exact code until the Opum Tasks icon exists;
// - the typecheck-ran proof (Q1 condition 3) is a positive control: the runner
//   plants two TypeScript probes that cannot typecheck -- one under hooks/
//   (.ts) and one under tests/ (.test.tsx) -- and a probe report that does not
//   name BOTH as TS diagnostics fails, so a validator that reports zero
//   TypeScript files checked, or checks only one of hooks/ or tests/, or only
//   .ts files, fails the gate instead of passing by absence.

/**
 * The closing line's `Typecheck:` suffix when no declaration for the running
 * Claude Code exists on this machine, so the extra local tsc step cannot
 * run.
 *
 * In a run whose validate report was judged clean, the validator's own
 * typecheck is the check that did run, and the line names it with the
 * version of the Claude Code whose own declaration it used. "NOT
 * TYPECHECKED" is reserved for a run in which validation problems mean
 * neither of the two checks came back clean.
 */
export function noDeclarationTypecheckLine(claudeVersion, validationProblems) {
  if (validationProblems > 0) return "NOT TYPECHECKED";
  return `checked by "claude plugin validate" ${claudeVersion}; the extra local tsc step did not run (no declaration on this machine)`;
}

/**
 * Q2 B (opum-doc ruling 2026-12-20, recorded in DEC-343): allow ICON_MISSING by
 * that exact code only. Every other strict finding still fails. A separate
 * low task adds the Opum Tasks icon; the allowance goes when it does.
 */
export const ICON_MISSING_CODE = "ICON_MISSING";

/**
 * The two planted probe files -- one hooks module (.ts under hooks/) and one
 * mod test (.test.tsx under tests/) -- and their deliberately invalid source.
 * Both must come back as a TypeScript diagnostic (OTSK-451 review note 1).
 */
export const TYPECHECK_PROBE_FILE = "typecheck-probe.ts";
export const TYPECHECK_PROBE_TEST_FILE = "typecheck-probe.test.tsx";
export const TYPECHECK_PROBE_FILES = [
  TYPECHECK_PROBE_FILE,
  TYPECHECK_PROBE_TEST_FILE,
];
export const TYPECHECK_PROBE_SOURCE =
  'const probe: number = "not a number";\nexport { probe };\n';
export const TYPECHECK_PROBE_TEST_SOURCE = TYPECHECK_PROBE_SOURCE;

const describe = (where, one) => {
  const at =
    typeof one?.path === "string" && one.path !== "" ? `${one.path}: ` : "";
  const message =
    typeof one?.message === "string" ? one.message : JSON.stringify(one);
  return `${where}: ${at}${message}`;
};

/**
 * Every problem in a `claude plugin validate --strict --json` report, as
 * strings; `[]` means clean apart from the allowed ICON_MISSING finding.
 */
export function modValidateProblems(report) {
  if (!report || typeof report !== "object" || Array.isArray(report))
    return ["claude plugin validate returned no JSON report"];
  const problems = [];
  const manifest = report.manifest ?? {};
  for (const one of manifest.errors ?? [])
    problems.push(describe("manifest error", one));
  for (const one of manifest.warnings ?? [])
    problems.push(describe("manifest warning", one));
  const contents = Array.isArray(report.contents) ? report.contents : [];
  for (const entry of contents) {
    const name =
      typeof entry?.file === "string" && entry.file !== ""
        ? entry.file
        : "(unknown file)";
    for (const one of entry?.errors ?? [])
      problems.push(describe(`${name} error`, one));
    for (const one of entry?.warnings ?? [])
      problems.push(describe(`${name} warning`, one));
  }
  const findings = Array.isArray(report.directory?.findings)
    ? report.directory.findings
    : [];
  for (const one of findings) {
    // Q2 B: exact code only; anything else, including another icon-adjacent or
    // directory finding, still fails.
    if (one?.code === ICON_MISSING_CODE) continue;
    const code = typeof one?.code === "string" ? one.code : "directory finding";
    const severity =
      typeof one?.severity === "string" ? ` (${one.severity})` : "";
    const message =
      typeof one?.message === "string" ? one.message : JSON.stringify(one);
    problems.push(`${code}${severity}: ${message}`);
  }
  if (report.success !== true && problems.length === 0)
    problems.push(
      "claude plugin validate reported success=false with no listed finding",
    );
  return problems;
}

/**
 * Whether a validate report from the planted-probe run proves the typecheck
 * actually ran: EVERY probe file must have at least one TypeScript diagnostic
 * (`error TS####`) reported against it. `ran: false` with `missing` naming
 * the probes not reported is the zero-TypeScript-files-checked state, or a
 * validator that checked only some of the files, and the job fails on it.
 */
export function typecheckProbeFinding(
  report,
  probeFiles = TYPECHECK_PROBE_FILES,
) {
  const probes = [...probeFiles];
  if (!report || typeof report !== "object" || Array.isArray(report))
    return {
      ran: false,
      diagnostics: 0,
      probeDiagnostics: 0,
      missing: probes,
    };
  const contents = Array.isArray(report.contents) ? report.contents : [];
  const counts = new Map(probes.map((one) => [one, 0]));
  let diagnostics = 0;
  for (const entry of contents) {
    const file = typeof entry?.file === "string" ? entry.file : "";
    for (const one of [...(entry?.errors ?? []), ...(entry?.warnings ?? [])]) {
      const message = typeof one?.message === "string" ? one.message : "";
      if (!/error TS\d+/.test(message)) continue;
      diagnostics += 1;
      for (const probe of probes) {
        if (file === probe || file.endsWith(`/${probe}`))
          counts.set(probe, (counts.get(probe) ?? 0) + 1);
      }
    }
  }
  const missing = probes.filter((one) => (counts.get(one) ?? 0) === 0);
  const probeDiagnostics = [...counts.values()].reduce(
    (sum, one) => sum + one,
    0,
  );
  return {
    ran: probes.length > 0 && missing.length === 0,
    diagnostics,
    probeDiagnostics,
    missing,
  };
}

/**
 * Everything that fails a mod-test validate step, from the main validate
 * report and the planted-probe report; `[]` when the main report is clean
 * apart from the allowed ICON_MISSING finding AND BOTH probes prove the
 * typecheck ran. A report with zero TypeScript files checked, or with a
 * probe not reported, fails here.
 */
export function modValidateGateProblems({ report, probeReport } = {}) {
  const problems = modValidateProblems(report);
  const proof = typecheckProbeFinding(probeReport);
  if (!proof.ran) {
    const which = proof.missing.join(", ");
    problems.push(
      proof.diagnostics === 0
        ? `typecheck proof failed: claude plugin validate reported zero TypeScript files checked (planted ${which} produced no TS diagnostic)`
        : `typecheck proof failed: claude plugin validate reported no TS diagnostic for planted ${which}`,
    );
  }
  return problems;
}

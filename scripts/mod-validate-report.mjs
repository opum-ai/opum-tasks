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
//   plants a TypeScript probe that cannot typecheck, and a probe report that
//   does not name it as a TS diagnostic means validate reported zero
//   TypeScript files checked -- green by absence, the defect being fixed.

/**
 * Q2 B (opum-doc ruling 2026-12-20, recorded in DEC-343): allow ICON_MISSING by
 * that exact code only. Every other strict finding still fails. A separate
 * low task adds the Opum Tasks icon; the allowance goes when it does.
 */
export const ICON_MISSING_CODE = "ICON_MISSING";

/** The planted probe file, under hooks/, and its deliberately invalid source. */
export const TYPECHECK_PROBE_FILE = "typecheck-probe.ts";
export const TYPECHECK_PROBE_SOURCE =
  'const probe: number = "not a number";\nexport { probe };\n';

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
 * actually ran: at least one TypeScript diagnostic (`error TS####`) reported
 * against the probe file. `ran: false` is the zero-TypeScript-files-checked
 * state the job fails on.
 */
export function typecheckProbeFinding(
  report,
  probeFile = TYPECHECK_PROBE_FILE,
) {
  if (!report || typeof report !== "object" || Array.isArray(report))
    return { ran: false, diagnostics: 0, probeDiagnostics: 0 };
  const contents = Array.isArray(report.contents) ? report.contents : [];
  let diagnostics = 0;
  let probeDiagnostics = 0;
  for (const entry of contents) {
    const file = typeof entry?.file === "string" ? entry.file : "";
    const isProbe = file === probeFile || file.endsWith(`/${probeFile}`);
    for (const one of [...(entry?.errors ?? []), ...(entry?.warnings ?? [])]) {
      const message = typeof one?.message === "string" ? one.message : "";
      if (!/error TS\d+/.test(message)) continue;
      diagnostics += 1;
      if (isProbe) probeDiagnostics += 1;
    }
  }
  return {
    ran: probeDiagnostics > 0,
    diagnostics,
    probeDiagnostics,
  };
}

/**
 * Everything that fails a mod-test validate step, from the main validate
 * report and the planted-probe report; `[]` when the main report is clean
 * apart from the allowed ICON_MISSING finding AND the probe proves the
 * typecheck ran. A report with zero TypeScript files checked fails here.
 */
export function modValidateGateProblems({ report, probeReport } = {}) {
  const problems = modValidateProblems(report);
  const proof = typecheckProbeFinding(probeReport, TYPECHECK_PROBE_FILE);
  if (!proof.ran)
    problems.push(
      `typecheck proof failed: claude plugin validate reported zero TypeScript files checked (planted hooks/${TYPECHECK_PROBE_FILE} produced no TS diagnostic)`,
    );
  return problems;
}

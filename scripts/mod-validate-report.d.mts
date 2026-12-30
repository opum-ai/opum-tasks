export const ICON_MISSING_CODE: "ICON_MISSING";
export const TYPECHECK_PROBE_FILE: string;
export const TYPECHECK_PROBE_TEST_FILE: string;
export const TYPECHECK_PROBE_FILES: readonly string[];
export const TYPECHECK_PROBE_SOURCE: string;
export const TYPECHECK_PROBE_TEST_SOURCE: string;
export function modValidateProblems(report: unknown): string[];
export function typecheckProbeFinding(
  report: unknown,
  probeFiles?: readonly string[],
): {
  readonly ran: boolean;
  readonly diagnostics: number;
  readonly probeDiagnostics: number;
  readonly missing: readonly string[];
};
export function modValidateGateProblems(input?: {
  report?: unknown;
  probeReport?: unknown;
}): string[];
export function noDeclarationTypecheckLine(
  claudeVersion: string,
  validationProblems: number,
): string;

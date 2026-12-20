export const ICON_MISSING_CODE: "ICON_MISSING";
export const TYPECHECK_PROBE_FILE: string;
export const TYPECHECK_PROBE_SOURCE: string;
export function modValidateProblems(report: unknown): string[];
export function typecheckProbeFinding(
  report: unknown,
  probeFile?: string,
): { readonly ran: boolean; readonly diagnostics: number; readonly probeDiagnostics: number };
export function modValidateGateProblems(input?: {
  report?: unknown;
  probeReport?: unknown;
}): string[];

// Types for the qualification gate reporter (OTSK-670, N1).

export interface GateReportEntry {
  readonly name: string;
  readonly status: string;
  readonly detail: unknown;
}

export interface GateReporter {
  readonly report: GateReportEntry[];
  record(name: string, status: string, detail: unknown): void;
  command(
    name: string,
    file: string,
    args: readonly string[],
    options?: Record<string, unknown>,
  ): Promise<string>;
  attempt(gate: () => Promise<unknown> | unknown): Promise<void>;
}

/**
 * Builds the report accumulator and the `record`, `command` and `attempt`
 * helpers prepublish.mjs uses. Importing this module has no side effects.
 */
export function createGateReporter(options: { root: string }): GateReporter;

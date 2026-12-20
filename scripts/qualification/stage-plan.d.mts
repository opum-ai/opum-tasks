// Types for the DEC-331 (a7) stage plan.

export interface PlanEntry {
  spec: string;
  sha256: string;
  sha512: string;
}

export function stageSpecs(
  version: string,
  launcherVersion: string,
): { name: string; version: string }[];

export function receiptStageSpecs(
  version: string,
): { name: string; version: string }[];

export function parseSha256Lines(text: string): Map<string, string>;

export function buildPlan(options: {
  bundleDir: string;
  version: string;
  launcherVersion: string;
  decide: boolean;
  decideStageFn?: (options: {
    spec: string;
    log?: (line: string) => void;
    listStages?: (pkgName: string) => Promise<unknown>;
  }) => Promise<number>;
  log?: (line: string) => void;
}): Promise<PlanEntry[]>;

export function buildReceiptPlan(options: {
  bundleDir: string;
  version: string;
  launcherVersion?: string;
  receiptPath: string;
  decide: boolean;
  decideStageFn?: (options: {
    spec: string;
    log?: (line: string) => void;
    listStages?: (pkgName: string) => Promise<unknown>;
  }) => Promise<number>;
  log?: (line: string) => void;
}): Promise<PlanEntry[]>;

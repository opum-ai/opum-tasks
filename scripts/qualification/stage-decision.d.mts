// Types for the DEC-331 re-stage decision (npm stage list, matched by version).

import type { StageListResult } from "./registry-visibility.d.mts";

export function parseSpec(
  spec: string,
): { name: string; version: string } | null;

export interface DecideStageOptions {
  spec: string;
  listStages?: (pkgName: string) => Promise<StageListResult>;
  view?: (args: readonly string[]) => Promise<string>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/** 0 stage it, 3 already live so skip it, 1 refuse, 2 usage. */
export function decideStage(options: DecideStageOptions): Promise<number>;

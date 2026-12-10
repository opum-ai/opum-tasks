// Types for the finalize-phase `latest` gate (DEC-331 item 4, OTSK-614).

import type { DistTags, ReadTags } from "../promote-release.d.mts";

export interface LatestState {
  readonly ok: boolean;
  readonly actual: string | null;
  readonly error?: string;
}

export interface RequireLatestOptions {
  version: string;
  packages?: readonly string[];
  tag?: string;
  attempts?: number;
  delayMs?: number;
  readTags?: ReadTags;
  sleepFn?: (ms: number) => Promise<unknown>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export function requireLatest(options: RequireLatestOptions): Promise<{
  ok: boolean;
  state: Map<string, LatestState>;
}>;

export type { DistTags };

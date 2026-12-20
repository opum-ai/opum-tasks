// Types for the pre-promotion dist-tag record (DEC-331 item 4, OTSK-614).

import type { PromotionRecord } from "../promote-release.d.mts";

export interface RecordedPromotion extends PromotionRecord {
  readonly path: string;
}

/** The commands a person runs to put every `latest` back. Printed, never run. */
export function rollbackLines(record: RecordedPromotion): string[];

export interface RecordDistTagsOptions {
  recordPath: string;
  version: string;
  launcherVersion: string;
  /** OTSK-684 N1 / DEC-317 (a17): stored-candidate route (stages six platforms at X). */
  storedCandidate?: boolean;
  plan?: (options: {
    version: string;
    launcherVersion: string;
    storedCandidate?: boolean;
  }) => Promise<
    { ok: true; record: PromotionRecord } | { ok: false; problems: string[] }
  >;
  write?: (path: string, data: string) => Promise<unknown>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/** 0 recorded, 1 refuse, 2 usage. */
export function recordDistTags(options: RecordDistTagsOptions): Promise<number>;

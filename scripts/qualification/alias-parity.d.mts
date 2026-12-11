// Types for the @opum-ai/quest alias parity gate (OTSK-631, Article 3.8).

export const ALIAS_PATH: string;

/** The root manifest, the source of X (OTSK-649). */
export const PACKAGE_PATH: string;

export type AliasParityVerdict =
  | { readonly ok: true; readonly problem: null; readonly message: string }
  | { readonly ok: false; readonly problem: string };

export function checkAliasParity(facts: {
  version: string;
  manifest: unknown;
  source?: string;
}): AliasParityVerdict;

export function requireAliasParity(options: {
  version: string;
  read?: () => Promise<unknown>;
  source?: string;
}): Promise<AliasParityVerdict>;

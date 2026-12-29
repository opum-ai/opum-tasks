/**
 * OTSK-714: the CLI lifeline Worker shares the write-lock counter owned by
 * `ports/write-lock.ts`. `scripts/check-layers.mjs` lets `cli` import only
 * `application`, never `ports`, so this module re-exports that one binding
 * without moving the counter out of the write-lock module where the lock and
 * the signal guard raise and lower it.
 */
export { writeLockCounter } from "../ports/write-lock.ts";

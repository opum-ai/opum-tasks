import { caseFold } from "unicode-case-folding";
import { z } from "zod";

import { printable } from "./agent-plugins.ts";
import { cleanAddresses } from "./clean-addresses.ts";
import { LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY } from "./data-directory.ts";

export const RECORD_SCHEMA_VERSION = 1 as const;

/** One thing wrong with one stored record. */
export interface RecordProblem {
  readonly file: string;
  /** Null for a file as a whole, such as `planning.json` itself. */
  readonly id: string | null;
  /** The path of the field, or null when the file as a whole is the problem. */
  readonly field: string | null;
  /** OTSK-742: always null. A record's content is never shown; a newer
   * record's whole-number `schemaVersion` stands in message texts only. */
  readonly value: null;
  readonly problem: string;
}

/** OTSK-742: what texts need and no output shows as a field. */
export interface ProblemOrigin {
  /** The entry of `planning.json` the problem is in, as `decisions[2]`. */
  readonly entry?: string;
  /** A newer record's whole-number `schemaVersion`. */
  readonly version?: string;
}

const origins = new WeakMap<RecordProblem, ProblemOrigin>();

export function originOf(problem: RecordProblem): ProblemOrigin {
  return origins.get(problem) ?? {};
}

export function noteOrigin(
  problem: RecordProblem,
  origin: ProblemOrigin,
): void {
  origins.set(problem, { ...originOf(problem), ...origin });
}

/**
 * OTSK-742: what a partial read met: each broken record, and each newer mark
 * of a record that was still read (`broken` false). A reader given no sink is
 * strict.
 */
export interface RecordSink {
  add(problem: RecordProblem, broken: boolean): void;
  /** OTSK-745: only `doctor` has this. It is told what other reads stop at. */
  readonly doctor?: {
    /** The file a healthy task or draft was read from. */
    located(id: string, file: string): void;
    duplicate(code: string, id: string, files: readonly string[]): void;
    /** A folder of tasks or drafts that can't be opened. */
    unlisted(folder: string): void;
  };
}

/** The form of an id in `planning.json`. */
export const PLANNING_ID_FORM = /^(?:M|DEC)-[1-9][0-9]*$/u;

/**
 * OTSK-742: the id to show for a record that may not be valid. It is content,
 * so it is null unless it has the form of an id.
 */
export function shownId(
  id: unknown,
  form: RegExp = canonicalIdPattern,
): string | null {
  return typeof id === "string" && form.test(id) ? id : null;
}

/** What a refusal had done when it met a record after a command's write. */
export const TASK_FILES_WRITTEN = "The task files were written";

/** Ends a read: broken records stop a strict one and go to a partial one's sink. */
export function reportBroken(
  broken: readonly RecordProblem[],
  sink: RecordSink | undefined,
): void {
  if (broken.length === 0) return;
  if (!sink) throw new RecordUnreadableError(broken);
  for (const problem of broken) sink.add(problem, true);
}

/**
 * OTSK-742: a strict read met broken records, or a view asked for one. The
 * message is a stable code; the CLI builds the sentence shown.
 */
export class RecordUnreadableError extends Error {
  readonly kind = "validation" as const;
  constructor(
    readonly records: readonly RecordProblem[],
    /** The records are targets of a dead command's journal, which is kept. */
    readonly journal = false,
    /** What the command had done when it met them. */
    readonly done: string = "Nothing was written",
  ) {
    super("record_unreadable");
  }

  /** The same refusal, met after the command had already written `done`. */
  after(done: string): RecordUnreadableError {
    return new RecordUnreadableError(this.records, this.journal, done);
  }
}

/**
 * OTSK-740: a write would change, move or delete a record that carries a
 * version mark this version does not know. The message is a stable code; the
 * sentence shown is built in the application layer, which knows the running
 * version.
 */
export class RecordNewerError extends Error {
  constructor(
    readonly records: readonly RecordProblem[],
    /** What the command had done. A command that wrote before it met the mark
     * says so here. */
    readonly done: string = "Nothing was written",
  ) {
    super("record_newer");
  }

  /** The same refusal, met after the command had already written `done`. */
  after(done: string): RecordNewerError {
    return new RecordNewerError(this.records, done);
  }
}

const KNOWN_SCHEMA_PATH =
  /(?:^|[\\/])schemas[\\/](?:task|draft|question|planning)\.json$/u;

/** A stored file as messages name it: from the data directory on. */
export function shownRecordPath(path: string): string {
  const slashed = path.replaceAll("\\", "/");
  for (const directory of [NEW_DATA_DIRECTORY, LEGACY_DATA_DIRECTORY]) {
    const at = `/${slashed}`.lastIndexOf(`/${directory}/`);
    if (at !== -1) return slashed.slice(at);
  }
  return slashed;
}

/** A stored text as messages show it: cleaned and cut short. */
export function shownText(text: string): string {
  return cleanAddresses(printable(text)).slice(0, 80);
}

/**
 * OTSK-740: the version marks of one stored record that this version does not
 * know, read from the content as it is, before any check of its shape. Known:
 * no `schemaVersion` or the number 1, and no `$schema` or a path to one of this
 * tool's own record schemas.
 */
export function newerMarks(
  raw: unknown,
  file: string,
  id: string | null,
): RecordProblem[] {
  if (raw === null || typeof raw !== "object") return [];
  const record = raw as Readonly<Record<string, unknown>>;
  const found: RecordProblem[] = [];
  const add = (field: string) => {
    const mark = {
      file,
      id,
      field,
      value: null,
      problem: "newer_version",
    };
    if (
      field === "schemaVersion" &&
      Number.isSafeInteger(record[field]) &&
      (record[field] as number) >= 0
    )
      noteOrigin(mark, { version: String(record[field]) });
    found.push(mark);
  };
  if (
    Object.hasOwn(record, "schemaVersion") &&
    record.schemaVersion !== RECORD_SCHEMA_VERSION
  )
    add("schemaVersion");
  if (Object.hasOwn(record, "$schema")) {
    const schema = record.$schema;
    if (
      typeof schema !== "string" ||
      schema.includes("://") ||
      !KNOWN_SCHEMA_PATH.test(schema)
    )
      add("$schema");
  }
  return found;
}

/** A leading byte-order mark, which the question store reads past and
 * `JSON.parse` does not. */
export function withoutByteOrderMark(text: string): string {
  return text.replace(/^\uFEFF/u, "");
}

/** {@link newerMarks} of a file's text. Text that is not JSON is broken, not
 * newer. */
export function newerMarksInText(
  text: string,
  file: string,
  id: string | null,
): RecordProblem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(withoutByteOrderMark(text));
  } catch {
    return [];
  }
  return newerMarks(raw, file, id);
}

/** The one refusal: throws when a write's records hold any newer mark. */
export function assertNoneNewer(problems: readonly RecordProblem[]): void {
  if (problems.length > 0) throw new RecordNewerError(problems);
}

export class RecordConflictError extends Error {
  readonly kind = "conflict" as const;
}

/**
 * A validation refusal. The message stays the stable machine code callers
 * branch on; `details`, when present, carries structured facts (the ids and
 * edge a refusal is about) for the CLI boundary to report in `input`/`hint`
 * without widening or renaming the message.
 */
export class RecordValidationError<
  Details = Record<string, unknown>,
> extends Error {
  readonly kind = "validation" as const;
  readonly details?: Details;
  constructor(message: string, details?: Details) {
    super(message);
    if (details !== undefined) this.details = details;
  }
}

/** ASCII-only `<prefix>-<sequence>`. The prefix is workspace-configurable and
 * deliberately excludes `-`, so the split into prefix and sequence stays
 * unambiguous; the sequence keeps its no-leading-zero, one-or-greater rule.
 * This validates structural well-formedness only: which prefix a given
 * workspace *generates* is a workspace-configuration concern (see
 * `.quest/workspace.toml`'s `taskIdPrefix`), never a domain-replay concern. */
const canonicalIdPattern = /^[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*$/;
export const canonicalIdSchema = z.string().regex(canonicalIdPattern);
export type CanonicalId = z.infer<typeof canonicalIdSchema>;

/** The same rule applied to a bare prefix, for validation at an input boundary. */
export const canonicalIdPrefixPattern = /^[A-Za-z][A-Za-z0-9]*$/;

/** Validates the ASCII-only canonical identifier spelling. */
export function canonicalId(value: string): CanonicalId {
  if (!canonicalIdPattern.test(value)) {
    throw new RecordValidationError(`Invalid canonical id: ${value}`);
  }
  return value;
}

export interface GlobalCounter {
  readonly schemaVersion: typeof RECORD_SCHEMA_VERSION;
  readonly revision: string;
  readonly nextSequence: string;
}

/** The Git CAS boundary for the one global canonical-id counter. */
export interface GitGlobalCounterStore {
  read(): Promise<GlobalCounter>;
  compareAndSwap(
    expectedRevision: string,
    replacement: GlobalCounter,
  ): Promise<{ readonly revision: string }>;
}

/**
 * Produces the CAS precondition and replacement counter record; the Git adapter
 * owns comparing `expectedRevision` and writing the result atomically.
 */
export function allocateCanonicalId(
  counter: GlobalCounter,
  expectedRevision: string,
  prefix = "T",
): { readonly id: CanonicalId; readonly replacement: GlobalCounter } {
  if (counter.revision !== expectedRevision) {
    throw new RecordConflictError("Global counter changed before allocation.");
  }
  if (!/^[1-9][0-9]*$/.test(counter.nextSequence)) {
    throw new RecordValidationError("Global counter sequence is invalid.");
  }
  if (!canonicalIdPrefixPattern.test(prefix)) {
    throw new RecordValidationError(`Invalid canonical id prefix: ${prefix}`);
  }
  const sequence = BigInt(counter.nextSequence);
  return {
    id: canonicalId(`${prefix}-${sequence}`),
    replacement: { ...counter, nextSequence: String(sequence + 1n) },
  };
}

/** Allocate from the Git-backed namespace counter in one compare-and-swap attempt. */
export async function allocateCanonicalIdFromGit(
  store: GitGlobalCounterStore,
  prefix = "T",
): Promise<{ readonly id: CanonicalId; readonly revision: string }> {
  const counter = await store.read();
  const allocation = allocateCanonicalId(counter, counter.revision, prefix);
  const committed = await store.compareAndSwap(
    counter.revision,
    allocation.replacement,
  );
  return { id: allocation.id, revision: committed.revision };
}

/** NFC plus Unicode default-case-fold comparison key; input spelling is retained. */
export function aliasKey(alias: string): string {
  if (alias.length === 0)
    throw new RecordValidationError("Alias cannot be empty.");
  return caseFold(alias.normalize("NFC"));
}

export interface Alias {
  readonly display: string;
  readonly key: string;
}

export function alias(display: string): Alias {
  return { display, key: aliasKey(display) };
}

/** What already holds an alias key: the owning task, and whether that key is
 * the task's own canonical id or one of its registered aliases. Carried from
 * where the occupied set is built rather than re-derived at a refusal, so the
 * provenance cannot drift from the claim it describes (QCLI-357, QCLI-322). */
export interface AliasOccupant {
  readonly taskId: string;
  readonly kind: "canonical" | "alias";
}

/** An alias in an occupied set, naming the task that holds it when the caller
 * knows. A bare {@link Alias} is still accepted everywhere one is. */
export interface OccupiedAlias extends Alias {
  readonly occupant?: AliasOccupant;
}

/** Where a colliding key was already claimed: live in the destination before
 * this batch, or by an earlier candidate in the same batch -- which is what a
 * positional renumbering shift produces. */
export type AliasCollisionOrigin = "destination" | "candidate";

export interface AliasCollision {
  readonly candidate: string;
  readonly conflictsWith: string;
  /** The candidate's 0-based position in the list handed to
   * {@link collectAliasCollisions}. A caller that needs to attribute a
   * collision to the record that OWNS this occurrence must key on the
   * occurrence, not on the candidate string: two records can produce the
   * same display, and the first claimant is then a different record from the
   * one being reported (QCLI-322 review, B1). */
  readonly index: number;
  /** The discriminator that tells a destination claim from an in-batch
   * collision without parsing the message (QCLI-322). */
  readonly origin: AliasCollisionOrigin;
  /** Present when the occupied set named who holds the key. */
  readonly occupant?: AliasOccupant;
}

interface ClaimedKey {
  readonly display: string;
  readonly origin: AliasCollisionOrigin;
  readonly occupant?: AliasOccupant;
}

/** Seeds the claimed-key map from the occupied set. A later entry wins, which
 * is this module's behaviour since before QCLI-322. */
function seedClaims(
  existing: readonly OccupiedAlias[],
): Map<string, ClaimedKey> {
  const seen = new Map<string, ClaimedKey>();
  for (const entry of existing) {
    const occupant = entry.occupant;
    seen.set(entry.key, {
      display: entry.display,
      origin: "destination",
      ...(occupant === undefined ? {} : { occupant }),
    });
  }
  return seen;
}

/** Names the occupant in a human message, so an operator can find the record
 * without a second read (QCLI-357). */
export function occupantClause(occupant: AliasOccupant | undefined): string {
  if (occupant === undefined) return "";
  return occupant.kind === "canonical"
    ? ` (the canonical id of ${occupant.taskId})`
    : ` (a registered alias of ${occupant.taskId})`;
}

/** Detects every collision before a caller attempts an authored write. */
export function assertAliasesAvailable(
  candidates: readonly string[],
  existing: readonly OccupiedAlias[],
): readonly Alias[] {
  const seen = seedClaims(existing);
  const result: Alias[] = [];
  for (const display of candidates) {
    const entry = alias(display);
    const claim = seen.get(entry.key);
    if (claim !== undefined) {
      throw new RecordConflictError(
        `Alias collision: ${JSON.stringify(display)} conflicts with ${JSON.stringify(claim.display)}${occupantClause(claim.occupant)}.`,
      );
    }
    seen.set(entry.key, { display: entry.display, origin: "candidate" });
    result.push(entry);
  }
  return result;
}

/**
 * Like {@link assertAliasesAvailable}, but collects every collision instead
 * of throwing at the first one. For a caller that must report the complete
 * conflict set in a single pass (a batch migration, for example) rather than
 * fail fast at write time and force the operator to rediscover the next
 * collision on a second attempt.
 *
 * Each collision says where the key was already claimed, and who holds it
 * when the occupied set knows: the same walk as the assert, so the two can
 * never disagree about a collision (QCLI-357, QCLI-322).
 */
export function collectAliasCollisions(
  candidates: readonly string[],
  existing: readonly OccupiedAlias[],
): readonly AliasCollision[] {
  const seen = seedClaims(existing);
  const collisions: AliasCollision[] = [];
  for (const [index, display] of candidates.entries()) {
    const entry = alias(display);
    const claim = seen.get(entry.key);
    if (claim !== undefined) {
      collisions.push({
        candidate: display,
        conflictsWith: claim.display,
        index,
        origin: claim.origin,
        ...(claim.occupant === undefined ? {} : { occupant: claim.occupant }),
      });
      continue;
    }
    seen.set(entry.key, { display: entry.display, origin: "candidate" });
  }
  return collisions;
}

const actorSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1),
    kind: z.literal("human"),
    roles: z.array(z.enum(["reviewer", "maintainer"])).default([]),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("delegated-agent"),
    accountableHumanId: z.string().min(1),
    roles: z.array(z.enum(["reviewer", "maintainer"])).default([]),
  }),
]);
export type Actor = z.infer<typeof actorSchema>;

/** Opaque declarations only: actor IDs deliberately make no authentication claim. */
export function declareActor(value: unknown): Actor {
  const parsed = actorSchema.safeParse(value);
  if (!parsed.success)
    throw new RecordValidationError("Invalid actor declaration.");
  if (
    parsed.data.kind === "delegated-agent" &&
    parsed.data.id === parsed.data.accountableHumanId
  ) {
    throw new RecordValidationError(
      "A delegated agent must name a distinct accountable human.",
    );
  }
  if (new Set(parsed.data.roles).size !== parsed.data.roles.length) {
    throw new RecordValidationError("Actor roles cannot be duplicated.");
  }
  return parsed.data;
}

/** Validates a declaration set, including links to declared accountable humans. */
export function declareActors(values: readonly unknown[]): readonly Actor[] {
  const actors = values.map(declareActor);
  const byId = new Map<string, Actor>();
  for (const actor of actors) {
    if (byId.has(actor.id))
      throw new RecordConflictError(`Duplicate actor id: ${actor.id}.`);
    byId.set(actor.id, actor);
  }
  for (const actor of actors) {
    if (actor.kind !== "delegated-agent") continue;
    if (byId.get(actor.accountableHumanId)?.kind !== "human") {
      throw new RecordValidationError(
        "A delegated agent must link to a declared accountable human.",
      );
    }
  }
  return actors;
}

export const taskEventSchema = z.object({
  schemaVersion: z.literal(RECORD_SCHEMA_VERSION),
  eventId: z.string().min(1),
  operationId: z.string().min(1),
  taskId: canonicalIdSchema,
  actorId: z.string().min(1),
  basis: z.string().min(1).nullable(),
  patch: z.record(z.string(), z.unknown()),
});
export type TaskEvent = z.infer<typeof taskEventSchema>;

export interface TaskMaterialization {
  readonly schemaVersion: typeof RECORD_SCHEMA_VERSION;
  readonly taskId: CanonicalId;
  readonly events: readonly string[];
  readonly state: Readonly<Record<string, unknown>>;
}

function sameJson(left: unknown, right: unknown): boolean {
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, canonicalize(entry)]),
      );
    }
    return value;
  };
  return (
    JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right))
  );
}

/** Append-only and operation-idempotent. Conflicting duplicate IDs fail before mutation. */
export function appendTaskEvent(
  events: readonly TaskEvent[],
  candidate: TaskEvent,
): readonly TaskEvent[] {
  const event = taskEventSchema.safeParse(candidate);
  if (!event.success) throw new RecordValidationError("Invalid task event.");
  const normalized = event.data;
  const duplicate = events.find(
    (item) =>
      item.eventId === normalized.eventId ||
      item.operationId === normalized.operationId,
  );
  if (duplicate !== undefined) {
    if (sameJson(duplicate, normalized)) return events;
    throw new RecordConflictError(
      "Duplicate event or operation id has different content.",
    );
  }
  if (events.some((item) => item.taskId !== normalized.taskId)) {
    throw new RecordValidationError(
      "A task event stream may contain one task only.",
    );
  }
  const expectedBasis = events.at(-1)?.eventId ?? null;
  if (normalized.basis !== expectedBasis) {
    throw new RecordConflictError(
      "Task event basis does not match the current event-stream head.",
    );
  }
  return [...events, normalized];
}

/** Replays only the authoritative events, in persisted order, with no hidden state. */
export function materializeTask(
  events: readonly TaskEvent[],
): TaskMaterialization {
  if (events.length === 0)
    throw new RecordValidationError(
      "Cannot materialize an empty task event stream.",
    );
  let accepted: readonly TaskEvent[] = [];
  let state: Record<string, unknown> = {};
  for (const event of events) {
    const next = appendTaskEvent(accepted, event);
    if (next === accepted) {
      throw new RecordConflictError(
        "Persisted task event stream contains a duplicate event or operation id.",
      );
    }
    accepted = next;
    state = { ...state, ...event.patch };
  }
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    taskId: events[0].taskId,
    events: events.map((event) => event.eventId),
    state,
  };
}

export function assertReplayMatches(
  events: readonly TaskEvent[],
  persisted: TaskMaterialization,
): void {
  if (!sameJson(materializeTask(events), persisted)) {
    throw new RecordConflictError(
      "Persisted task materialization drifted from event replay.",
    );
  }
}

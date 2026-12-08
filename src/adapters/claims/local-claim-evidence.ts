import { createHash } from "node:crypto";
import {
  type ClaimEvent,
  type ClaimHistory,
  evaluateClaim,
  replayClaimHistory,
} from "../../domain/claims/claims.ts";
import { OpumAgentWorkflowError } from "../../domain/claims/opum-agent-workflow.ts";
import type { Actor, CanonicalId } from "../../domain/records.ts";
import {
  aliasKey,
  canonicalId,
  RecordValidationError,
} from "../../domain/records.ts";
import {
  activeDataDirectory,
  classifyDataDirectory,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import { type TaskState, taskState } from "../../domain/tasks/tasks.ts";
import type {
  ClaimEvidencePort,
  TaskRelationshipCasWriter,
  TaskRelationshipRecord,
} from "../../ports/claims.ts";
import type { GitPort } from "../../ports/git.ts";

/**
 * Deterministic, collision-resistant mapping of an opaque public identity to
 * a fixed safe path. The identity never enters a filesystem or tree path.
 */
export function safeStorageName(identity: string): string {
  return `${createHash("sha256").update(identity, "utf8").digest("hex")}`;
}

/** OTSK-601: which data directory a commit carries. Adapters may not import
 * the application's shared helper, so the ref rule lives here too: the new
 * directory wins when present, the legacy one otherwise. */
async function dataDirectoryAtRevision(
  git: GitPort,
  repositoryPath: string,
  revision: string,
): Promise<string> {
  const hasTree = async (path: string): Promise<boolean> => {
    try {
      await git.treeHash(repositoryPath, revision, path);
      return true;
    } catch {
      return false;
    }
  };
  if (await hasTree(NEW_DATA_DIRECTORY))
    return activeDataDirectory(
      classifyDataDirectory({ hasNew: true, hasLegacy: false }),
    );
  const hasLegacy = await hasTree(LEGACY_DATA_DIRECTORY);
  return activeDataDirectory(
    classifyDataDirectory({ hasNew: false, hasLegacy }),
  );
}

function unreadable(): OpumAgentWorkflowError {
  return new OpumAgentWorkflowError(
    "OPUM_WORKFLOW_QUEST_INCOMPATIBLE",
    "Relationship evidence is unreadable.",
  );
}

function corruptClaimEvidence(): OpumAgentWorkflowError {
  return new OpumAgentWorkflowError(
    "OPUM_WORKFLOW_QUEST_STATE",
    "Claim history failed CAS replay.",
  );
}

const RELATIONSHIP_SCHEMA_KEYS = new Set([
  "schemaVersion",
  "id",
  "taskId",
  "kind",
  "state",
  "holder",
  "baseRef",
  "settlementRef",
]);
const RELATIONSHIP_KINDS = new Set(["claim", "correlation"]);
const RELATIONSHIP_STATES = new Set([
  "accepted",
  "delivered",
  "working",
  "cancelled",
  "rejected",
  "expired",
  "superseded",
  "done",
]);
const LIVE_CORRELATION_STATES = new Set(["accepted", "delivered", "working"]);
const TERMINAL_RELATIONSHIP_STATES = new Set([
  "cancelled",
  "rejected",
  "expired",
  "superseded",
  "done",
]);

/**
 * Closed authoritative schema validation on Git-object content. Exact keys,
 * exact types, closed kind/state vocabularies, kind-appropriate holder rules,
 * and internal id agreement. Returns the validated record or throws a stable
 * redacted diagnostic.
 */
export function validateRelationshipRecord(
  value: unknown,
  requestedId: string,
): TaskRelationshipRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw unreadable();
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!RELATIONSHIP_SCHEMA_KEYS.has(key)) throw unreadable();
  }
  for (const key of [
    "schemaVersion",
    "id",
    "taskId",
    "kind",
    "state",
    "baseRef",
    "settlementRef",
  ]) {
    if (!(key in record)) throw unreadable();
  }
  if (record.schemaVersion !== 1) throw unreadable();
  if (typeof record.id !== "string" || record.id.length === 0)
    throw unreadable();
  if (record.id !== requestedId) {
    throw new OpumAgentWorkflowError(
      "OPUM_WORKFLOW_QUEST_INCOMPATIBLE",
      "Relationship record identity does not match the request.",
    );
  }
  if (typeof record.taskId !== "string" || record.taskId.length === 0) {
    throw unreadable();
  }
  if (typeof record.kind !== "string" || !RELATIONSHIP_KINDS.has(record.kind)) {
    throw unreadable();
  }
  if (
    typeof record.state !== "string" ||
    !RELATIONSHIP_STATES.has(record.state)
  ) {
    throw unreadable();
  }
  const declaresHolder =
    "holder" in record &&
    record.holder !== undefined &&
    typeof record.holder === "string";
  if ("holder" in record && record.holder !== undefined && !declaresHolder) {
    throw unreadable();
  }
  if (record.kind === "claim" && declaresHolder) {
    // Claim holder identity comes exclusively from the live lease.
    throw unreadable();
  }
  if (record.kind === "correlation" && !declaresHolder) {
    throw unreadable();
  }
  if (typeof record.baseRef !== "string" || record.baseRef.length === 0) {
    throw unreadable();
  }
  if (
    typeof record.settlementRef !== "string" ||
    record.settlementRef.length === 0
  ) {
    throw unreadable();
  }
  return {
    schemaVersion: 1,
    id: record.id,
    taskId: record.taskId,
    kind: record.kind as "claim" | "correlation",
    state: record.state as TaskRelationshipRecord["state"],
    ...(declaresHolder ? { holder: record.holder as string } : {}),
    baseRef: record.baseRef,
    settlementRef: record.settlementRef,
  };
}

/**
 * Revision-pinned evidence read over Git objects. Every read resolves content
 * at one immutable commit, so hostile worktree symlinks cannot affect what is
 * consumed; no worktree filesystem access occurs at all.
 */
export class GitSnapshotEvidence implements ClaimEvidencePort {
  constructor(
    private readonly git: GitPort,
    private readonly repositoryPath: string,
    /** The immutable revision every evidence object is read from. */
    readonly revision: string,
  ) {}

  private directoryPromise?: Promise<string>;

  private directory(): Promise<string> {
    if (this.directoryPromise === undefined)
      this.directoryPromise = dataDirectoryAtRevision(
        this.git,
        this.repositoryPath,
        this.revision,
      );
    return this.directoryPromise;
  }

  private async blob(path: string): Promise<string | null> {
    return this.git.readBlob(this.repositoryPath, this.revision, path);
  }

  async events(taskId: CanonicalId): Promise<readonly ClaimEvent[]> {
    const text = await this.blob(
      `${await this.directory()}/claims/${String(taskId)}.jsonl`,
    );
    if (text === null) return [];
    const seen = new Set<string>();
    const events: ClaimEvent[] = [];
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw corruptClaimEvidence();
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw corruptClaimEvidence();
      }
      const event = parsed as Record<string, unknown>;
      if (typeof event.eventId !== "string") throw corruptClaimEvidence();
      if (seen.has(event.eventId)) throw corruptClaimEvidence();
      seen.add(event.eventId);
      events.push(parsed as unknown as ClaimEvent);
    }
    return events;
  }

  async actors(): Promise<readonly Actor[]> {
    const text = await this.blob(
      `${await this.directory()}/claims/actors.json`,
    );
    if (text === null) return [];
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) throw corruptClaimEvidence();
      return parsed as Actor[];
    } catch (error) {
      if (error instanceof OpumAgentWorkflowError) throw error;
      throw corruptClaimEvidence();
    }
  }

  async relationship(id: string): Promise<TaskRelationshipRecord | null> {
    const text = await this.blob(
      `${await this.directory()}/relationships/${safeStorageName(id)}.json`,
    );
    if (text === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw unreadable();
    }
    return validateRelationshipRecord(parsed, id);
  }

  /**
   * Stdin transport: deterministically resolves the authoritative
   * relationship record for a task. Ambiguous matches fail closed.
   */
  async relationshipForTask(
    taskId: string,
  ): Promise<TaskRelationshipRecord | null> {
    const files = [
      ...(await this.git.listFiles(
        this.repositoryPath,
        this.revision,
        `${await this.directory()}/relationships`,
      )),
    ]
      .filter((file) => file.endsWith(".json"))
      .sort();
    const matches: TaskRelationshipRecord[] = [];
    const liveCorrelations: TaskRelationshipRecord[] = [];
    const liveClaims: TaskRelationshipRecord[] = [];
    const claimCandidates: TaskRelationshipRecord[] = [];
    const nonLiveMatches: TaskRelationshipRecord[] = [];
    for (const file of files) {
      const text = await this.blob(file);
      if (text === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw unreadable();
      }
      let record: TaskRelationshipRecord;
      try {
        record = validateRelationshipRecord(
          parsed,
          String((parsed as { id?: unknown }).id),
        );
      } catch (error) {
        if (error instanceof OpumAgentWorkflowError) throw error;
        throw unreadable();
      }
      const matching = record.taskId === taskId;
      if (!matching) continue;
      if (record.kind === "correlation") {
        if (LIVE_CORRELATION_STATES.has(record.state)) {
          liveCorrelations.push(record);
        } else {
          nonLiveMatches.push(record);
        }
        continue;
      }
      // Claim-kind candidates: record state is classified FIRST, so a
      // terminal/superseded/done claim record can never be promoted to live
      // merely because some task-level lease is live. Only non-terminal claim
      // records earn CAS replay liveness against the committed history.
      if (TERMINAL_RELATIONSHIP_STATES.has(record.state)) {
        nonLiveMatches.push(record);
        continue;
      }
      claimCandidates.push(record);
    }
    let history: ClaimHistory | undefined;
    let liveLease = false;
    let anomalyCount = 0;
    if (claimCandidates.length > 0) {
      // One snapshot read shared by every claim candidate; a corrupt or
      // unordered committed history is repository state corruption and fails
      // closed instead of silently demoting candidates to non-live.
      const events = await this.events(taskId);
      const actors = await this.actors();
      try {
        history = events.length
          ? replayClaimHistory(events, actors)
          : undefined;
        const evaluation = evaluateClaim(history, new Date());
        liveLease = Boolean(history?.lease) && evaluation.status === "live";
        anomalyCount =
          (evaluation.anomalies?.length ?? 0) +
          (history?.anomalies.length ?? 0);
      } catch (error) {
        if (error instanceof OpumAgentWorkflowError) throw error;
        throw corruptClaimEvidence();
      }
    }
    for (const record of claimCandidates) {
      if (liveLease && anomalyCount === 0) {
        liveClaims.push(record);
      } else {
        nonLiveMatches.push(record);
      }
    }
    matches.push(...liveCorrelations, ...liveClaims);
    if (matches.length > 1) {
      throw new OpumAgentWorkflowError(
        "OPUM_WORKFLOW_QUEST_INCOMPATIBLE",
        "Multiple live relationship records bind this task.",
      );
    }
    if (matches.length === 1) return matches[0] ?? null;
    if (nonLiveMatches.length > 1) {
      throw new OpumAgentWorkflowError(
        "OPUM_WORKFLOW_QUEST_INCOMPATIBLE",
        "Multiple relationship records bind this task.",
      );
    }
    if (nonLiveMatches.length === 1) {
      // Single non-live match: surface it so the evaluator classifies the
      // stable STATE diagnostic.
      return nonLiveMatches[0] ?? null;
    }
    return null;
  }

  /**
   * Resolves the bound task from the same pinned snapshot. Returns null when
   * absent so the caller maps it onto ABSENT.
   */
  async task(
    reference: string,
  ): Promise<{ id: string; status: string } | null> {
    const files = (
      await this.git.listFiles(
        this.repositoryPath,
        this.revision,
        `${await this.directory()}/tasks`,
      )
    )
      .filter((file) => file.endsWith(".json"))
      .sort();
    const tasks: TaskState[] = [];
    for (const file of files) {
      const text = await this.blob(file);
      if (text === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw unreadable();
      }
      // Authoritative domain validation: malformed committed records fail
      // closed instead of being skipped.
      let state: TaskState;
      try {
        state = taskState(parsed as TaskState);
      } catch {
        throw unreadable();
      }
      tasks.push(state);
    }
    const seen = new Set<string>();
    for (const task of tasks) {
      if (seen.has(task.id)) throw unreadable();
      seen.add(task.id);
    }
    const aliasOwners = new Map<string, string>();
    for (const task of tasks) {
      for (const alias of task.aliases) {
        const key = aliasKey(alias);
        const owner = aliasOwners.get(key);
        if (owner !== undefined && owner !== task.id) throw unreadable();
        aliasOwners.set(key, task.id);
      }
    }
    // Deterministic resolution with the repository's own reference semantics.
    let match: TaskState | undefined;
    for (const task of tasks) {
      if (
        ![task.id, ...task.aliases].some(
          (value) => aliasKey(value) === aliasKey(reference),
        )
      ) {
        continue;
      }
      if (match && match.id !== task.id) {
        throw new OpumAgentWorkflowError(
          "OPUM_WORKFLOW_QUEST_INCOMPATIBLE",
          "Task reference is ambiguous.",
        );
      }
      match ??= task;
    }
    return match ? { id: match.id, status: match.status } : null;
  }
}

/**
 * Production-owned CAS claim repository over the Git operation seam. Reads
 * return one snapshot's tasks/actors/events with the pinned revision; append
 * enforces expectedRevision + operationId + ownedPaths and commits atomically.
 */
export class LocalClaimRepository {
  constructor(
    private readonly git: GitPort,
    private readonly repositoryPath: string,
    private readonly targetRef = "HEAD",
  ) {}

  async read(): Promise<{
    revision: string;
    tasks: readonly { id: string; aliases: readonly string[] }[];
    actors: readonly Actor[];
    events: readonly ClaimEvent[];
  }> {
    const revision = await this.git.readRevision(
      this.repositoryPath,
      this.targetRef,
    );
    const evidence = new GitSnapshotEvidence(
      this.git,
      this.repositoryPath,
      revision,
    );
    const dataDirectory = await dataDirectoryAtRevision(
      this.git,
      this.repositoryPath,
      revision,
    );
    const files = await this.git.listFiles(
      this.repositoryPath,
      revision,
      `${dataDirectory}/tasks`,
    );
    const tasks: { id: string; aliases: readonly string[] }[] = [];
    const seenIds = new Set<string>();
    const aliasOwners = new Map<string, string>();
    for (const file of [...files].sort()) {
      if (!file.endsWith(".json")) continue;
      const text = await this.git.readBlob(this.repositoryPath, revision, file);
      if (text === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new RecordValidationError("Invalid task state.");
      }
      let state: TaskState;
      try {
        state = taskState(parsed as TaskState);
      } catch (error) {
        if (error instanceof RecordValidationError) throw error;
        throw new RecordValidationError("Invalid task state.");
      }
      if (seenIds.has(state.id)) {
        throw new RecordValidationError("Duplicate canonical task id.");
      }
      seenIds.add(state.id);
      for (const alias of state.aliases) {
        const key = aliasKey(alias);
        const owner = aliasOwners.get(key);
        if (owner !== undefined && owner !== state.id) {
          throw new RecordValidationError("Duplicate task alias.");
        }
        aliasOwners.set(key, state.id);
      }
      tasks.push({ id: state.id, aliases: state.aliases });
    }
    const actorList = await evidence.actors();
    const allEvents: ClaimEvent[] = [];
    for (const file of await this.git.listFiles(
      this.repositoryPath,
      revision,
      `${dataDirectory}/claims`,
    )) {
      if (!file.endsWith(".jsonl")) continue;
      const text = await this.git.readBlob(this.repositoryPath, revision, file);
      if (text === null) continue;
      for (const line of text.split("\n")) {
        if (line.trim().length === 0) continue;
        allEvents.push(JSON.parse(line) as ClaimEvent);
      }
    }
    return { revision, tasks, actors: actorList, events: allEvents };
  }

  async append(request: {
    event: ClaimEvent;
    expectedRevision: string;
    operationId: string;
    ownedPaths: readonly string[];
  }): Promise<
    | { kind: "success"; revision: string }
    | {
        kind: "conflict";
        expectedRevision: string;
        actualRevision: string;
        operationId: string;
        ownedPaths: readonly string[];
      }
  > {
    // The sole authoritative path is derived internally from the validated
    // canonical event taskId; caller-selected paths are never trusted.
    const canonicalTaskId = String(canonicalId(String(request.event.taskId)));
    const directory = await dataDirectoryAtRevision(
      this.git,
      this.repositoryPath,
      this.targetRef,
    );
    const derivedPath = `${directory}/claims/${canonicalTaskId}.jsonl`;
    const ownedPaths = [...request.ownedPaths];
    if (ownedPaths.length !== 1 || ownedPaths[0] !== derivedPath) {
      throw new RecordValidationError("claim_owned_path_mismatch");
    }
    const actual = await this.git.readRevision(
      this.repositoryPath,
      this.targetRef,
    );
    if (actual !== request.expectedRevision) {
      return {
        kind: "conflict",
        expectedRevision: request.expectedRevision,
        actualRevision: actual,
        operationId: request.operationId,
        ownedPaths,
      };
    }
    const existing =
      (await this.git.readBlob(this.repositoryPath, actual, derivedPath)) ?? "";
    // Blob reads are trimmed; re-add the line separator deterministically.
    const base = existing.length > 0 ? `${existing}\n` : "";
    const content = `${base}${JSON.stringify(request.event)}\n`;
    const result = await this.git.commit({
      repositoryPath: this.repositoryPath,
      targetRef: this.targetRef,
      expectedRevision: request.expectedRevision,
      operationId: request.operationId,
      message: `claim ${request.operationId}`,
      ownedPaths,
      changes: [{ path: derivedPath, content }],
    });
    return result.kind === "success"
      ? { kind: "success", revision: result.revision }
      : {
          kind: "conflict",
          expectedRevision: request.expectedRevision,
          actualRevision: result.actualRevision,
          operationId: request.operationId,
          ownedPaths,
        };
  }
}

/** CAS relationship writer over the Git operation seam (repository-owned). */
export class LocalTaskRelationshipCasWriter
  implements TaskRelationshipCasWriter
{
  constructor(
    private readonly git: GitPort,
    private readonly repositoryPath: string,
    private readonly targetRef = "HEAD",
  ) {}

  async write(request: {
    record: TaskRelationshipRecord;
    expectedRevision: string;
    operationId: string;
  }) {
    const actual = await this.git.readRevision(
      this.repositoryPath,
      this.targetRef,
    );
    if (actual !== request.expectedRevision) {
      return {
        kind: "conflict" as const,
        expectedRevision: request.expectedRevision,
        actualRevision: actual,
        operationId: request.operationId,
      };
    }
    const directory = await dataDirectoryAtRevision(
      this.git,
      this.repositoryPath,
      actual,
    );
    const path = `${directory}/relationships/${safeStorageName(request.record.id)}.json`;
    const result = await this.git.commit({
      repositoryPath: this.repositoryPath,
      targetRef: this.targetRef,
      expectedRevision: request.expectedRevision,
      operationId: request.operationId,
      message: `relationship ${request.operationId}`,
      ownedPaths: [path],
      changes: [
        { path, content: `${JSON.stringify(request.record, null, 2)}\n` },
      ],
    });
    return result.kind === "success"
      ? { kind: "success" as const, revision: result.revision }
      : {
          kind: "conflict" as const,
          expectedRevision: request.expectedRevision,
          actualRevision: result.actualRevision,
          operationId: request.operationId,
        };
  }
}

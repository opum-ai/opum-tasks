#!/usr/bin/env bun
// OTSK-571: first, so its launch-parent capture runs before the import graph.
import { armLifeline } from "./lifeline.ts";
import { quietBrokenPipe } from "./broken-pipe.ts";
import { Database } from "bun:sqlite";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Command } from "commander";
import {
  bothPresentReadNotice,
  isWriteCommand,
  LEGACY_WRITE_GUARD_ACTIVE,
  legacyOnlyWriteRefusal,
} from "../application/legacy-write-guard.ts";
import {
  bothFoldersNotice,
  bothFoldersRefusal,
  sameFolder,
} from "../application/both-folders.ts";
import {
  assertMinimumVersion,
  MinimumVersionError,
  minimumVersionDoctorIssues,
  minimumVersionHint,
  minimumVersionInput,
  minimumVersionMessage,
  minimumVersionProblem,
  unreadDoctorIssues,
  unreadWarning,
} from "../application/minimum-version.ts";
import {
  agentInstructionPathForTarget,
  type AgentInstructionCheck,
  type AgentInstructionTarget,
  checkLeftoverQuestSkill,
  generatesQuestSkillFile,
  inspectQuestAgentInstructions,
  inspectQuestSkillFile,
  legacyClaudeQuestSkillPath,
  legacyCodexQuestSkillPath,
  questAgentInstructions,
  questSkillPath,
  questSkillPathForTarget,
  questSkillPathsForTargets,
  updateQuestAgentInstructions,
  updateQuestSkillFile,
} from "../application/agents/agent-instructions.ts";
import {
  type AgentPluginCheck,
  type AgentRuntime,
  detectQuestPlugin,
  questPluginId,
  runtimeForTarget,
  updateQuestPlugin,
} from "../application/agents/agent-plugins.ts";
import { findQuestGuide, questGuides } from "../application/agents/guides.ts";
import { startBrowserServer } from "../application/browser/browser.ts";
import type { QuestTaskBindingV1Response } from "../application/claims/opum-agent-workflow.ts";
import {
  OpumAgentWorkflowBindingService,
  OpumAgentWorkflowError,
  parseStrictJson,
  parseTaskBindingRequestV1,
} from "../application/claims/opum-agent-workflow.ts";
import {
  commandManifest,
  diagnostic,
  exitCodeFor,
  manifestCommandsFor,
  manifestResult,
  type OutputMode,
  selectOutputMode,
} from "../application/command-contract.ts";
import { commandHelp } from "../application/command-help.ts";
import {
  COMMAND_NAME,
  consumeLegacyMarker,
} from "../application/legacy-alias.ts";
import {
  BOOLEAN_FLAGS,
  describeFlag,
  REPEATABLE_CREATE_FLAGS,
  REPEATABLE_EDIT_BATCH_FLAGS,
  REPEATABLE_EDIT_FLAGS,
  REPEATABLE_LIST_FLAGS,
} from "../application/command-parameters.ts";
import {
  type BacklogIdAllocation,
  BacklogAliasCollisionError,
  BacklogMigrationRefusedError,
} from "../application/migration/backlog-public.ts";
import type {
  DecisionDecidedBy,
  DecisionScope,
  DecisionStatus,
  PlanningService,
} from "../application/planning/planning.ts";
import {
  type Decision,
  readDecidedAt,
  withDecidedAt,
} from "../application/planning/decided-at.ts";
import {
  FOLDER_GONE,
  startFolderGone,
} from "../application/process/start-program.ts";
import {
  QuestionRevisionError,
  type QuestionService,
  questionRevision,
} from "../application/questions/questions.ts";
import { answeredSinceLastChange } from "../application/tasks/answered.ts";
import type {
  AcrossRefsCoverage,
  AcrossRefsFilter,
  AcrossRefsUnreadable,
} from "../application/refs/across-refs.ts";
import { cleanAddresses } from "../application/refs/across-refs.ts";
import {
  allocateId,
  allocationLockTimeoutHint,
  IdAllocationLockTimeoutError,
  IdAllocationWorktreeReadError,
  type IdAllocation,
  releaseIdBlock,
} from "../application/tasks/id-allocation.ts";
import {
  type DuplicateIdentityRecord,
  LocalTaskRepository,
  RecordDuplicateIdentityError,
  RestoreFailedError,
} from "../application/tasks/local-task-repository.ts";
import { RemovalValueNotFoundError } from "../application/tasks/edit-patch.ts";
import { dataDirectoryAtRevision } from "../application/tasks/data-directory-at-ref.ts";
import { draftRevision } from "../application/tasks/record-revision.ts";
import {
  assignedToOthers,
  changesAssignees,
  onlyComments,
  type TaskNotices,
  taskNotices,
  waitingFor,
} from "../application/tasks/notices.ts";
import {
  readTaskAtRef,
  RefNotResolvableError,
  RefRecordDuplicateError,
  RefRecordsUnreadableError,
  TaskNotFoundAtRefError,
} from "../application/tasks/read-at-ref.ts";
import {
  type DependencyCycleDetails,
  type DependencyTargetAmbiguousDetails,
  type DependencyTargetNotFoundDetails,
  DraftPromotionFieldError,
  findCommittedDuplicateClaim,
  type LocatedDraft,
  RecordValidationError,
  SurvivorNotFoundError,
  type TaskGraphRefusalDetails,
  type TaskResolutionKind,
  type TaskService,
  type TaskVocabularyContext,
  defaultTaskLifecyclePolicy,
  orderIds,
  TASK_LOCATIONS,
  taskResolutionKinds,
  VocabularyValueError,
  WriteLockHeldError,
  writeLockHeldHint,
} from "../application/tasks/tasks.ts";
import {
  type AgentSkillSource,
  initializeWorkspace,
  isValidTaskIdPrefix,
  reconfigureWorkspace,
  resolveInitializedWorkspace,
  resolveWorkspaceConfiguration,
  taskIdPrefixProblem,
  WorkspaceError,
} from "../application/workspaces/workspaces.ts";
import {
  BaseNotFoundError,
  overviewWorktrees,
} from "../application/overview/worktrees.ts";
import {
  newerDoctorIssues,
  newerRecordHint,
  newerRecordMessage,
  RecordNewerError,
} from "../application/record-newer.ts";
import {
  type AllowedValues,
  DRAFT_FOLDERS,
  incompleteBoardNote,
  inFolders,
  planningEntries,
  RecordReport,
  type RecordScope,
  type RecordSink,
  RecordUnreadableError,
  shownRecordPath,
  TASK_FOLDERS,
  unreadableDoctorIssues,
  unreadableRefusal,
} from "../application/record-report.ts";
import { QUEST_VERSION } from "../application/version.ts";
import {
  COMPARE_DUPLICATES,
  duplicateDoctorIssues,
  KEEP_DIFFERENT_RECORDS,
  questionMissingDoctorIssues,
  settingDoctorIssues,
} from "../application/doctor-graph.ts";
import {
  settleWorkJournal,
  takeWorkNotices,
  unfinishedQuestion,
  WORK_JOURNAL,
} from "../application/work/write-set.ts";
import { cleanRecordForDisplay } from "../application/clean-record.ts";
import {
  dispatchTrackerTaskCommand,
  recordFromMutation,
  TrackerWriteConflictError,
  withCheckPositions,
  withNoteCap,
  withoutComputedFields,
} from "./commands/task/index.ts";
import {
  createAcrossRefsService,
  createAskAndBlock,
  createAgentInstructionPort,
  createAgentPluginPort,
  createBacklogImportService,
  createContinuityCheckService,
  createGitPort,
  createPlanningService,
  createQuestionService,
  createTaskBindingModel,
  createDraftService,
  createTaskService,
  createWorkspacePort,
  hasDataDirectory,
  resolveActiveDataDirectory,
  resolveDataDirectory,
  taskStoreOverride,
} from "./composition.ts";
import { initGate, nonInteractiveInitNotice } from "./init-gate.ts";
import {
  leftoverSkillLines,
  MigrationConflict,
  MigrationStagingFailure,
  migrateDataDirectory,
  assertGitReadable,
} from "../application/migration/data-directory-migrate.ts";
import {
  recordsInGit,
  type RecordsCheck,
} from "../application/migration/records-in-git.ts";
import { migrationSmokeResult } from "./migration-smoke.ts";
import { renderHumanPayload, renderTabSeparatedRows } from "./render.ts";

const VERSION = QUEST_VERSION;

/** Retains the program identity for embedders; subprocess routing uses runQuest. */
export function createQuestProgram(): Command {
  return new Command()
    .name("quest")
    .description("Opum Tasks tracker CLI")
    .version(VERSION);
}

export interface InvocationResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function failure(
  errorType: Parameters<typeof diagnostic>[0],
  message: string,
  options: Parameters<typeof diagnostic>[2] = {},
): InvocationResult {
  // Every string of an error envelope is cleaned before it is written.
  const error = JSON.parse(
    JSON.stringify(diagnostic(errorType, message, options)),
    (_key, value: unknown) =>
      typeof value === "string" ? cleanAddresses(value) : value,
  ) as ReturnType<typeof diagnostic>;
  return {
    stdout: "",
    stderr: `${JSON.stringify(error)}\n`,
    exitCode: exitCodeFor(error.error_type),
  };
}

/** OTSK-762: `--decided-at`, read before anything is written. */
function decidedAtInput(
  value: string | undefined,
  now: Date,
): { readonly at?: string } | { readonly refusal: InvocationResult } {
  if (value === undefined) return {};
  const read = readDecidedAt(value, now);
  if ("at" in read) return read;
  return {
    refusal: failure(
      "usage",
      read.problem === "future"
        ? "--decided-at can't be in the future. Nothing was written."
        : "--decided-at needs a date, a time and a zone, such as 2026-12-29T15:00:00Z or 2026-12-29T17:00:00+02:00. Nothing was written.",
      { input: { decidedAt: value } },
    ),
  };
}

function decidedAtStatusRefusal(): InvocationResult {
  return failure(
    "validation",
    "--decided-at is only for a decision that is accepted or superseded. Nothing was written.",
  );
}

const REF_IS_AN_ADDRESS = "--ref takes the name of a ref, not an address.";

/** `scheme://`, or an `@` with `:` before it or `host:` after it: no ref name can
 *  hold a `:`. A name such as `pkg@2.0.0-rc.next` or `jeremy@corp.com/fix`, and
 *  `user@{upstream}`, is none of these. */
function isAddress(value: string): boolean {
  return (
    value.includes("://") ||
    /:.*@(?!\{)/u.test(value) ||
    /@(\[|[\p{L}\p{N}.-]+:)/u.test(value)
  );
}

/**
 * QCLI-266: keys `quest help` prints before the alphabetical rest. `summary`
 * and `usage` are the only lines that show a command's positional form, and
 * they used to render last, under ~50 lines of alphabetized field and flag
 * names -- so anything that truncates never reached them.
 */
const HELP_PRIORITY_KEYS = ["summary", "usage", "flags"] as const;

/**
 * QCLI-289: a global counter, deliberately not per-command (agreed with
 * opum-cli-e2e -- a bounded coarse-recheck cost beats an unbounded
 * per-command versioning obligation). Bump this, and only this, the moment
 * any command's `data` payload shape changes in a way an existing decoder
 * would misread. Distinct from `schemaVersion`, which stays the outer
 * envelope-wrapper version.
 */
const CONTRACT_VERSION = 1;

/** The additive top-level keys a command MAY carry beside `data` -- `scope`
 * and `coverage` on listings (QCLI-316, QCLI-417), `ref` on `task view --ref`
 * (QCLI-519) -- all of which sit AFTER `data` and BEFORE `principal`. The
 * bounded slot matters: `contractVersion` is asserted at exact index 1 by a
 * consumer, and `principal` must stay last. `EnvelopeExtras` rather than
 * `ListingExtras`, because `task view --ref` is not a listing (round-1
 * review, NIT). */
interface EnvelopeExtras {
  readonly scope?: ListingScope;
  readonly coverage?: AcrossRefsCoverage;
  /**
   * QCLI-519: what `task view --ref` read, and which commit it resolved to.
   * Additive and in the same bounded slot as `scope`/`coverage` -- after
   * `data`, before `principal` -- so `contractVersion` stays at index 1 and
   * `principal` stays last. Absent on every read that did not name a ref.
   */
  readonly ref?: TaskRefProvenance;
  /** OTSK-766: what a task write tells the caller besides its result. */
  readonly warnings?: TaskNotices["extras"]["warnings"];
  readonly waiting?: TaskNotices["extras"]["waiting"];
  /** OTSK-764: the tasks `question ask --blocks` blocked. */
  readonly blocks?: readonly string[];
}

/**
 * QCLI-519: the ref provenance a `task view --ref` answer carries, beside
 * `data`. `ref` is the caller's spelling of the ref (so an answer about
 * `HEAD~2` says so rather than only naming a sha), and `sha` is the commit the
 * ref resolved to -- the thing a reader needs to reproduce the read.
 */
interface TaskRefProvenance {
  readonly ref: string;
  readonly sha: string;
}

/** The part of an `edit-batch` item's answer that OTSK-766 reads. */
interface BatchReply {
  readonly kind: string;
  readonly task?: { readonly id: string; readonly assignees?: string[] };
}

/** OTSK-766: the notices' lines in front of whatever stderr already says. */
function withNotices(
  result: InvocationResult,
  notices: TaskNotices,
): InvocationResult {
  if (notices.stderr === "") return result;
  return { ...result, stderr: `${notices.stderr}${result.stderr ?? ""}` };
}

/** OTSK-766: who the task was assigned to before an edit that moves it. A
 * reference that can't be read gets no warning; the write says why. */
async function assignedBefore(
  tasks: Awaited<ReturnType<typeof createTaskService>>,
  reference: string,
) {
  try {
    return await tasks.view(reference);
  } catch {
    return undefined;
  }
}

/** OTSK-766: who the tasks of a batch were assigned to before the items that
 * move their assignment. ONE read for the whole batch; a reference that
 * can't be resolved names nobody, and a failed read leaves the refusal to
 * the write. */
async function assignedBeforeBatch(
  tasks: Awaited<ReturnType<typeof createTaskService>>,
  references: readonly string[],
): Promise<ReadonlyMap<string, Awaited<ReturnType<typeof assignedBefore>>>> {
  try {
    return await tasks.viewReferences(references);
  } catch {
    return new Map(references.map((reference) => [reference, undefined]));
  }
}

/** OTSK-766: who waits for a task that just ended. The write has happened, so
 * a failed read is said, not thrown. */
async function waitingOn(
  tasks: Awaited<ReturnType<typeof createTaskService>>,
  finished: Parameters<typeof waitingFor>[0],
) {
  try {
    return { waiting: waitingFor(finished, await tasks.list()), unread: "" };
  } catch {
    return {
      waiting: [],
      unread: `Note: The tasks that wait for ${finished.id} could not be read.\n`,
    };
  }
}

function output(
  data: object | readonly unknown[],
  mode: OutputMode,
  priorityKeys: readonly string[] = [],
  extras: EnvelopeExtras = {},
  // QCLI-312: `--fields` renders its projection as one tab-separated row per
  // record, which the kind-agnostic `renderHumanPayload` cannot produce without
  // learning about field order. Only the `task list --fields` path passes one;
  // every other listing keeps the default renderer, and `--json` ignores it.
  humanRenderer?: () => string,
): InvocationResult {
  const success = data as {
    readonly schemaVersion: unknown;
    readonly kind: unknown;
    readonly data: unknown;
  };
  // QCLI-316. `scope` is additive and sits BEFORE `principal`, which the
  // shared command contract fixes as the last top-level key -- presence and
  // position are separate constraints there and only presence is obvious.
  // Additive top-level keys on a SUCCESS envelope are permitted (the
  // `contractVersion` precedent, QCLI-289); a consumer that does not know the
  // key ignores it and still reads the same `data`.
  //
  // QCLI-417 adds `coverage` in the same slot and for the same reason. The two
  // are never emitted together: `--across-refs` emits `coverage` and
  // supersedes `scope` (the same job done completely), and every other listing
  // keeps `scope`'s shipped shape.
  const envelope = {
    schemaVersion: success.schemaVersion,
    contractVersion: CONTRACT_VERSION,
    kind: success.kind,
    data: success.data,
    ...(extras.scope === undefined ? {} : { scope: extras.scope }),
    ...(extras.coverage === undefined ? {} : { coverage: extras.coverage }),
    ...(extras.ref === undefined ? {} : { ref: extras.ref }),
    ...(extras.warnings === undefined ? {} : { warnings: extras.warnings }),
    ...(extras.waiting === undefined ? {} : { waiting: extras.waiting }),
    ...(extras.blocks === undefined ? {} : { blocks: extras.blocks }),
    principal: null,
  };
  return {
    stdout:
      mode === "json"
        ? `${JSON.stringify(envelope)}\n`
        : `${humanRenderer === undefined ? renderHumanPayload(envelope.data, priorityKeys) : humanRenderer()}${
            extras.scope === undefined ? "" : renderScopeFooter(extras.scope)
          }${
            extras.coverage === undefined
              ? ""
              : renderCoverageFooter(extras.coverage)
          }${extras.ref === undefined ? "" : renderRefFooter(extras.ref)}`,
    stderr: "",
    exitCode: 0,
  };
}

/** OTSK-723: `recordsInGit` is for programs. Text stays as it was, plus one
 * line where a shallow clone left the records unchecked. */
function outputWithRecordsCheck(
  kind: string,
  data: object,
  check: RecordsCheck,
  mode: OutputMode,
): InvocationResult {
  return output(
    { schemaVersion: 1, kind, data: { ...data, recordsInGit: check } },
    mode,
    [],
    {},
    () =>
      `${renderHumanPayload(data)}${
        !check.checked && check.reason === "shallow-clone"
          ? `Records in Git: not checked. ${check.hint}\n`
          : ""
      }`,
  );
}

/** What a `--across-refs` listing was able to read, in prose (QCLI-417 AC5).
 * The incomplete half is the load-bearing one: an unanswered question about
 * the repository must not read as "nothing is open". */
function renderCoverageFooter(coverage: AcrossRefsCoverage): string {
  const read = coverage.refsRead.map((entry) =>
    entry.pullRequest === null
      ? entry.ref
      : `${entry.ref} (${entry.pullRequest})`,
  );
  const unread = coverage.refsUnreadable.map(
    (entry) => entry.ref ?? "the open-pull-request list",
  );
  if (coverage.complete)
    return `\nRead ${read.length} ref(s): ${read.join(", ")}. Every ref in the ${coverage.population} population was read, so a "nothing open" answer here holds for the repository.\n`;
  return `\nRead ${read.length} ref(s)${read.length === 0 ? "" : `: ${read.join(", ")}`}. NOT read: ${unread.join(", ")}. Coverage is INCOMPLETE (population ${coverage.population}): a "nothing open" answer from this listing does NOT hold for the repository.\n`;
}

/**
 * What object a task listing actually answered about (QCLI-316).
 *
 * `quest task list --status "In Progress"` reads the checked-out ref's
 * `.quest/` and nothing else, while the rule that sends a session to it --
 * "check nothing is still open before you report clear" -- is asking about the
 * REPOSITORY. The two diverge for exactly the tasks most likely to be
 * forgotten, the ones still on an unmerged branch, and the failure direction
 * is the bad one: an empty list reads as THE CHECK PASSING rather than as THE
 * CHECK NOT RUNNING. Reported by opum-doc after an empty In Progress list on
 * `dev` missed a task that was In Progress with an open PR.
 */
interface ListingScope {
  /** The branch answered about, or null when HEAD is detached / not Git. */
  readonly branch: string | null;
  /** Whether other refs were consulted at all -- never left to inference. */
  readonly otherRefsRead: boolean;
  /**
   * Task ids carried by another ref and absent from this one. Present only
   * when `otherRefsRead`, and EMPTY IS A RESULT: it says the listing is
   * load-bearing, which is the answer the caller actually wanted.
   */
  readonly unseenTaskIds?: readonly string[];
}

function renderScopeFooter(scope: ListingScope): string {
  const where =
    scope.branch === null
      ? "the checked-out revision"
      : `branch ${scope.branch}`;
  if (!scope.otherRefsRead)
    return `\nAnswered about ${where}. Other refs may carry task records that were not read.\n`;
  const unseen = scope.unseenTaskIds ?? [];
  if (unseen.length === 0)
    return `\nAnswered about ${where}. No task record exists on any other ref that is absent here.\n`;
  return `\nAnswered about ${where}. ${unseen.length} task record(s) exist on other refs and were NOT read: ${unseen.join(", ")}. An empty or filtered list here is not an answer about the repository.\n`;
}

/**
 * QCLI-519: which commit a `task view --ref` read answered about, in prose, on
 * the {@link renderScopeFooter} pattern. Without it the plain (non-`--json`)
 * form shows the record and neither the ref the caller named nor the commit it
 * resolved to -- so a human reader cannot reproduce what they just read
 * (round-1 review, MINOR 6). The ref is echoed as spelled, never the peeled
 * form.
 */
function renderRefFooter(ref: TaskRefProvenance): string {
  return `\nRead at ${ref.ref} (commit ${ref.sha}).\n`;
}

/**
 * The human and `--plain` sentences DEC-238 (a6) fixes (QCLI-532). They are
 * printed as their own records and never appear in `--json`, which carries the
 * structure instead (`plugin.override` names the settings file and its scope).
 * The bytes follow DEC-238 (a9) 5-7 and are coordinated with lore-cli
 * (LCLI-765) with the plugin id swapped, so the same statement reads
 * identically from both CLIs. The override line prints BEFORE the dump, and so
 * before the remedy inside it; the coverage line prints after.
 *
 * The reachability line is deliberately absent: it fires in lore only when
 * skill_source is "plugin" and no per-repo skill exists, and quest has no
 * skill-source concept at all -- its guidance reaches agents through the
 * managed CLAUDE.md block. Its quest wording is an open question for
 * opum-doc, not something this CLI invents.
 */
/** DEC-238 (a10): the collaborator clause sits inside the one override line,
 * for the committed project-file row only, byte-identical in lore-cli
 * (LCLI-766). Every other row keeps the (a9) line unchanged. */
const overrideCollaboratorClause = " for every collaborator";

function renderAgentCheckLines(data: {
  readonly state?: string;
  readonly plugin?: AgentPluginCheck;
}): { readonly before: string; readonly after: string } {
  const plugin = data.plugin;
  if (plugin === undefined) return { before: "", after: "" };
  const override = plugin.override;
  const before =
    override === undefined
      ? ""
      : `plugin-claude-override ${override.file} (${override.scope} scope) sets ${questPluginId} to disabled${
          override.scope === "project" ? overrideCollaboratorClause : ""
        }, and is the effective setting in this checkout\n`;
  const after =
    data.state === undefined
      ? ""
      : `agents-coverage ${data.state} covers the managed block and the skill file only, not plugin enablement\n`;
  return { before, after };
}

/**
 * QCLI-417 / DEC-40: `quest task list --across-refs`.
 *
 * The envelope kind is its own (`task.list-across-refs`) because the payload
 * is its own shape -- one entry per task id with a states array, not a row per
 * record -- and `coverage` replaces `scope` here: the branch-scoped notice
 * says what was NOT read, while coverage says what the population WAS, which is
 * the question this command exists to answer. `scope` keeps its shipped shape
 * on every other listing.
 *
 * Exit codes are the ruling on the record: 0 for complete coverage, 6 (the
 * error envelope, `error_type` "drift" -- the closed union already carries it
 * and is deliberately not widened) for incomplete coverage with the coverage
 * object in `input` and the unreadable refs named in the message, 3 when
 * origin or origin/dev is absent, 2 for usage. Exit 5 is never reached from
 * here: an id whose statuses disagree is DATA (exit 0, `conflict: true`), as is
 * a genuine id collision (`identity: "collision"`, QCLI-432), not a command
 * conflict, so 5 stays reserved for write conflicts.
 *
 * `--allow-partial` downgrades the exit-6 case to a success envelope with
 * `complete: false` and the unreadable refs still named. It does NOT downgrade
 * a read of ZERO refs: that is not partial coverage, it is no coverage, and it
 * cannot be told apart from a wrong repository or an unreachable remote.
 */
async function acrossRefsListing(
  parsed: NonNullable<ReturnType<typeof flags>>,
  mode: OutputMode,
  root: string,
): Promise<InvocationResult> {
  const acrossRefsFlags = [
    "--across-refs",
    "--allow-partial",
    "--ref",
    "--pr",
    "--status",
    "--exclude-status",
    "--label",
    "--assignee",
    "--unassigned",
    "--milestone",
    "--parent",
    "--priority",
    "--type",
    "--search",
    "--limit",
    "--sort",
    "--include-archived",
    "--unresolved-at-completion",
  ];
  if (!only(parsed, acrossRefsFlags))
    return usageFailure(
      parsed,
      acrossRefsFlags,
      "task list --across-refs received invalid arguments.",
    );
  if (parsed.values.has("--assignee") && parsed.values.has("--unassigned"))
    return failure(
      "usage",
      "task list --assignee and --unassigned cannot be combined.",
    );
  if (parsed.values.get("--ref")?.some(isAddress))
    return failure("usage", REF_IS_AN_ADDRESS);
  // `--ready` is deliberately absent from the list above rather than
  // implemented approximately: readiness is evaluated over one coherent
  // dependency graph, and a PR head may carry a task whose dependency is not
  // on that branch at all, so evaluating it there would either fail the ref or
  // answer about a graph nobody has. The usage error names it.
  const pullRequests = (parsed.values.get("--pr") ?? []).map((value) => {
    if (!/^[1-9][0-9]*$/u.test(value))
      throw new FlagUsageError(
        `--pr takes a positive pull request number, one per occurrence; got ${JSON.stringify(value)}.`,
      );
    return Number(value);
  });
  const filter: AcrossRefsFilter = {
    status: one(parsed, "--status"),
    excludeStatuses: csvValues(parsed, "--exclude-status"),
    labels: parsed.values.get("--label"),
    assignees: csvValues(parsed, "--assignee"),
    unassigned: parsed.values.has("--unassigned") || undefined,
    milestoneId: one(parsed, "--milestone"),
    parentId: one(parsed, "--parent"),
    priority: one(parsed, "--priority"),
    types: csvValues(parsed, "--type"),
    search: one(parsed, "--search"),
    unresolvedAtCompletion:
      parsed.values.has("--unresolved-at-completion") || undefined,
    includeArchived: parsed.values.has("--include-archived") || undefined,
    // The cast is the narrowing `sortValue` performed: it returned a field
    // only after finding it in exactly ACROSS_REFS_SORT_FIELDS.
    sort: sortValue(
      one(parsed, "--sort"),
      ACROSS_REFS_SORT_FIELDS,
    ) as AcrossRefsFilter["sort"],
    limit: limitValue(one(parsed, "--limit")),
  };

  // R4: the lock wrapper records any unlocked-path note here instead of
  // writing process.stderr directly. Prepending it keeps the note BEFORE any
  // error envelope, which must stay the LAST line of stderr; the normal locked
  // path contributes nothing.
  const notes: string[] = [];
  const outcome = await (async () => {
    const view = createAcrossRefsService((line) =>
      notes.push(cleanAddresses(line)),
    );
    try {
      return await view.view({
        repositoryPath: root,
        refs: parsed.values.get("--ref"),
        pullRequests,
        allowPartial: parsed.values.has("--allow-partial"),
        filter,
      });
    } catch (error) {
      // T1: if the inner view THROWS on an unlocked path (a refused --parent,
      // a rejected --status, a git/IO failure), runQuest's outer catch builds a
      // fresh envelope and never reaches finish() below. Write the notes now --
      // they precede that envelope, which is emitted last -- so the run is not
      // silent, then rethrow to the normal error mapping.
      //
      // QCLI-568 NIT 4: a DESTROYED or unwritable stderr must not mask the
      // view's own error. If the write throws, the caller still needs the
      // rethrown error, so the note is lost rather than the failure replaced.
      try {
        for (const line of notes) process.stderr.write(line);
      } catch {
        // Fall through to `throw error`: the error is the load-bearing output.
      }
      throw error;
    }
  })();
  const finish = (result: InvocationResult): InvocationResult =>
    notes.length === 0
      ? result
      : { ...result, stderr: `${notes.join("")}${result.stderr}` };
  if (outcome.kind === "absent")
    return finish(
      failure("not_found", outcome.message, {
        hint: `\`${COMMAND_NAME} task list\` without --across-refs answers about this checkout alone and still works.`,
      }),
    );

  const { entries, coverage } = outcome;
  const readZeroRefs = coverage.refsRead.length === 0;
  if (
    !coverage.complete &&
    (!parsed.values.has("--allow-partial") || readZeroRefs)
  ) {
    const unread = coverage.refsUnreadable.map(acrossRefsRefName);
    const message = readZeroRefs
      ? `task list --across-refs read 0 refs: ${unread.join(", ")}. An empty read is a failure, not a pass -- it cannot be told apart from a wrong repository, a wrong ref, or an unreachable remote.`
      : `task list --across-refs read ${coverage.refsRead.length} of ${coverage.refsRead.length + coverage.refsUnreadable.length} planned ref(s) and could not read ${unread.join(", ")}. Coverage is incomplete, so this is NOT a statement about the repository.`;
    // QCLI-563: the view now writes a read cache under
    // `<git-common-dir>/quest/across-refs-cache/` (refs that did read are
    // cached even when another ref was unreadable), so the hint names exactly
    // what is and is not written. No opum-cli-e2e suite asserts the old text
    // ("Nothing was written -- the view is read-only"; read by ref 2026-11-21).
    return finish(
      failure("drift", message, {
        input: { coverage },
        hint: "No ref, tracker record or working-tree file was written; only the across-refs read cache under <git-common-dir>/quest/across-refs-cache/ and the whole-result records under <git-common-dir>/quest/across-refs-results/ may have been. `--allow-partial` emits the partial view with coverage.complete false and the same refs named, for a caller that can act on a known-incomplete answer.",
      }),
    );
  }

  return finish(
    output(
      { schemaVersion: 1, kind: "task.list-across-refs", data: entries },
      mode,
      [],
      { coverage },
    ),
  );
}

/** How one unreadable ref reads in a message. The discovery failure has no
 * ref of its own -- it is about a population that could not be listed. */
function acrossRefsRefName(entry: AcrossRefsUnreadable): string {
  return entry.ref ?? "the open-pull-request list";
}

/**
 * Ids present on some other ref and absent from this one -- a SET DIFFERENCE,
 * deliberately, not a count (QCLI-316).
 *
 * opum-doc built the naive version against a single non-dev ref and got 122
 * lines, essentially all of which `dev` already held: useless as a notice and
 * worse than useless as a safety signal, because a session that sees 122 lines
 * after an empty list learns nothing and stops reading it the second time.
 * Subtracting what the current ref carries left exactly one line -- the task
 * the empty list had missed. Measured here across 20 refs: ~4,500 raw rows,
 * ZERO after the difference. The notice's APPEARANCE is the signal, so being
 * silent in the ordinary case is the property to design for.
 *
 * The subtrahend must span tasks/, completed/ AND archive/tasks/: a record can
 * sit in `tasks/` on a branch and `completed/` on dev, and comparing only
 * `tasks/` would report it as a phantom open task on every ref.
 *
 * FILENAMES ONLY, like the id allocator this borrows from
 * ({@link idsOnOtherRefs}) -- one tree listing per ref, never a
 * `git show` and never a JSON parse. That is what keeps it free of a merge
 * policy: the allocator's cross-ref operation is max-over-integers, which
 * cannot disagree with itself, whereas READING status across refs would have
 * to answer "which ref wins when two carry the same id with different
 * statuses", and inventing a merge policy for tracker state is a much larger
 * decision than this. Existence is the most this can report without acquiring
 * that question, and existence is enough to tell a caller their empty list is
 * not load-bearing. See DEC-6.
 */
async function taskRecordIdsOnOtherRefs(
  git: ReturnType<typeof createGitPort>,
  root: string,
): Promise<readonly string[] | null> {
  try {
    const refs = await git.listRefs(root);
    if (refs.length === 0) return null;
    const current = await git.currentBranch(root);
    const idsOn = async (ref: string) => {
      // OTSK-601: each ref carries its own layout.
      const directory = await dataDirectoryAtRevision(git, root, ref);
      const listings = await Promise.all(
        TASK_LOCATIONS.map((subdirectory) =>
          git.listFiles(root, ref, `${directory}/${subdirectory}`),
        ),
      );
      return new Set(
        listings
          .flat()
          .filter((file) => file.endsWith(".json"))
          .map((file) =>
            file.slice(file.lastIndexOf("/") + 1, -".json".length),
          ),
      );
    };
    const here = await idsOn(
      current === null ? "HEAD" : `refs/heads/${current}`,
    );
    const unseen = new Set<string>();
    for (const ref of refs) {
      for (const id of await idsOn(ref)) if (!here.has(id)) unseen.add(id);
    }
    return [...unseen].sort(orderIds);
  } catch {
    // Same degradation as the allocator: a `.quest` directory with no Git
    // behind it keeps today's local-only behaviour exactly, and a listing is
    // never failed because a cross-ref check could not run.
    return null;
  }
}

type ChecklistEntry =
  | string
  | {
      readonly index: number;
      readonly text: string;
      readonly checked: boolean;
    };

/**
 * QCLI-336: `unresolvedAtCompletion` is computed by `tasks.complete()`
 * (application/tasks/tasks.ts) and persisted on the record. QCLI-479 (opum-doc
 * DEC-172 (4ae)): a COMPLETION REFRESHES it rather than writing it once, so a
 * task demoted, amended and completed again carries the unresolved set of that
 * later completion. This type describes the shape the CLI reads back off
 * `data`, not something it computes itself any more.
 */
type UnresolvedChecklistItem = {
  readonly index: number;
  readonly text: string;
};

function describeUnresolved(
  label: string,
  total: number,
  items: readonly UnresolvedChecklistItem[],
): string | undefined {
  if (items.length === 0) return undefined;
  const named = items.map((item) => `#${item.index} "${item.text}"`).join("; ");
  return `${label}: ${items.length} of ${total} unchecked (${named})`;
}

/**
 * Contract §5 (opum-cli-e2e's check.stderrSilentOnSuccess) tolerates a
 * "warning"-prefixed line on an otherwise successful stderr, which is exactly
 * the channel this needs: exit 0 and the record stay a genuine success, but
 * the gap does not go unmentioned the way it did before QCLI-252.
 */
function completionWarning(
  task: {
    readonly id: string;
    readonly acceptanceCriteria: readonly ChecklistEntry[];
    readonly definitionOfDone: readonly ChecklistEntry[];
  },
  unresolved: {
    readonly acceptanceCriteria: readonly UnresolvedChecklistItem[];
    readonly definitionOfDone: readonly UnresolvedChecklistItem[];
  },
): string {
  const parts = [
    describeUnresolved(
      "acceptance criteria",
      task.acceptanceCriteria.length,
      unresolved.acceptanceCriteria,
    ),
    describeUnresolved(
      "definition of done",
      task.definitionOfDone.length,
      unresolved.definitionOfDone,
    ),
  ].filter((part): part is string => part !== undefined);
  return `Warning: task ${task.id} completed with unresolved checklist items -- ${parts.join("; ")}. This does not block completion; see ${COMMAND_NAME} instructions task-finalization.`;
}

/**
 * QCLI-311 (option 2, ruled 2026-09-29): `task complete` relocates the record
 * from .quest/tasks/ to .quest/completed/ and nothing stages that rename, so
 * the commit delivering a completion has to carry both sides. The dangerous
 * habit is a repo-wide `git add -A`, which also stages any unrelated tracked
 * file merely missing from the working tree -- measured, not hypothetical:
 * the 2026-09-15 incident where a "tracker-only" commit also deleted
 * npm/quest-darwin-arm64 (LICENSE, package.json, the 64 MB binary), caught
 * only by check-package-artifacts.mjs. This names the scoped add instead.
 *
 * QCLI-412: three more commands relocate a record -- `close` and `archive`
 * out of .quest/tasks/, and `demote` back into it -- and each reaches a
 * DIFFERENT destination, so the path is read from the mutation's own
 * `relocatedTo` rather than from a command-to-directory table here. That is
 * also what makes `demote` correct in both of its shapes: it relocates only
 * when the record was outside `tasks`, and the hint stays silent when it was
 * not, because nothing moved and there is no rename to stage.
 *
 * Human surface only, on the renderScopeFooter pattern: appended to text
 * output, never a field in the JSON envelope -- a machine-readable field is a
 * contract change and was explicitly out of scope for this slice. The prose
 * lives in the task-finalization guide (application/agents/guides.ts).
 */
async function relocationStagingHint(
  root: string,
  task: { readonly id: string },
  relocatedTo: string | undefined,
  lead: string,
): Promise<string> {
  if (relocatedTo === undefined) return "";
  // OTSK-601: name the directory the record actually moved within.
  const dataDirectory = await resolveActiveDataDirectory(root);
  return `\n${lead} ${task.id}: the record moved to ${dataDirectory}/${relocatedTo}/${task.id}.json. Stage the move before committing with a scoped add -- git add -A ${dataDirectory}/ -- not a repo-wide git add -A, which would also stage unrelated deletions.\n`;
}

/**
 * The verb the hint opens with, per relocating command (QCLI-412). Only
 * presentation lives here: the DESTINATION is never taken from this table, so
 * a command whose destination changes cannot be described wrongly by it.
 */
const RELOCATION_LEAD: Record<string, string> = {
  complete: "Completed",
  close: "Closed",
  archive: "Archived",
  demote: "Demoted",
};

/** Merges human help content into manifest entries for `quest help` output
 * only; `commandManifest`/`quest manifest` are never touched. Flags carry
 * their value shape (QCLI-266): a bare list of flag names cannot tell a
 * reader that `--label` is repeated per item while `--acceptance-criteria`
 * takes one JSON array, and getting that wrong is a usage error the caller
 * only learns about after the fact. */
function withHelp(entries: ReturnType<typeof manifestCommandsFor>) {
  return entries.map((entry) => {
    const help = commandHelp[entry.name];
    return {
      ...entry,
      ...help,
      ...(help
        ? { flags: help.flags.map((flag) => describeFlag(flag, entry.name)) }
        : {}),
    };
  });
}

class FlagUsageError extends Error {}

/** OTSK-601: a write the DEC-317 guard refuses; carried to the catch below. */
class LegacyWriteRefusal extends Error {
  constructor(
    message: string,
    /** OTSK-736: with two folders, the hint and what differs. */
    readonly details?: Parameters<typeof diagnostic>[2],
  ) {
    super(message);
  }
}

function resolveOutputModes(argv: readonly string[]): {
  readonly arguments: readonly string[];
  readonly json: boolean;
  readonly plain: boolean;
} {
  let json = false;
  let plain = false;
  const arguments_: string[] = [];
  for (const argument of argv) {
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (argument === "--plain") {
      plain = true;
      continue;
    }
    arguments_.push(argument);
  }
  return { arguments: arguments_, json, plain };
}

/**
 * Collects `argv` into flag values. It does NOT know the command's accepted
 * set -- that is applied afterwards by `only()` at each dispatch site -- so a
 * non-repeatable flag seen twice is recorded in `duplicates` rather than
 * rejected here (QCLI-355). Rejecting it during collection asserted that the
 * flag exists: a repeated flag the command has never had was told "may only
 * be provided once" instead of "Unrecognized flag", so the caller retried it
 * once per call. `only()` names an unknown flag first and reports the arity
 * error only for a flag the command accepts.
 */
function flags(
  argv: readonly string[],
  repeatableValueFlags: readonly string[] = [],
):
  | {
      readonly values: Map<string, string[]>;
      readonly duplicates: readonly string[];
      readonly json: boolean;
      readonly plain: boolean;
    }
  | undefined {
  const values = new Map<string, string[]>();
  const duplicates: string[] = [];
  const duplicate = (flag: string) => {
    if (!duplicates.includes(flag)) duplicates.push(flag);
  };
  const json = argv.includes("--json");
  const plain = argv.includes("--plain");
  const repeatable = new Set(repeatableValueFlags);
  const booleanFlags = new Set<string>(BOOLEAN_FLAGS);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equals = argument?.indexOf("=") ?? -1;
    const flag = equals === -1 ? argument : argument?.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : argument?.slice(equals + 1);
    if (flag === "--json") {
      if (inlineValue !== undefined)
        throw new FlagUsageError("--json does not take a value.");
      continue;
    }
    if (flag === "--plain") {
      if (inlineValue !== undefined)
        throw new FlagUsageError("--plain does not take a value.");
      continue;
    }
    if (!flag?.startsWith("--")) return undefined;
    if (booleanFlags.has(flag)) {
      if (inlineValue !== undefined)
        throw new FlagUsageError(`${flag} does not take a value.`);
      if (values.has(flag)) duplicate(flag);
      values.set(flag, []);
      continue;
    }
    const value = inlineValue ?? argv[index + 1];
    if (
      value === undefined ||
      (inlineValue === undefined && value.startsWith("--"))
    )
      throw new FlagUsageError(
        `${flag} requires a value; use ${flag}=<value> if the value begins with --.`,
      );
    const entries = values.get(flag) ?? [];
    if (entries.length > 0 && !repeatable.has(flag)) duplicate(flag);
    entries.push(value);
    values.set(flag, entries);
    if (inlineValue === undefined) index += 1;
  }
  return { values, duplicates, json, plain };
}

function one(
  parsed: NonNullable<ReturnType<typeof flags>>,
  name: string,
): string | undefined {
  const values = parsed.values.get(name);
  if (!values) return undefined;
  if (values.length !== 1)
    throw new FlagUsageError(`${name} may only be provided once.`);
  return values[0];
}

function only(
  parsed: NonNullable<ReturnType<typeof flags>>,
  allowed: readonly string[],
): boolean {
  if (unknownFlags(parsed, allowed).length > 0) return false;
  // QCLI-355: every flag is one this command accepts, so a repeat is now
  // genuinely an arity error rather than a guess at a flag that never existed.
  const [repeated] = parsed.duplicates;
  if (repeated !== undefined)
    throw new FlagUsageError(`${repeated} may only be provided once.`);
  return true;
}

/**
 * Flags the caller passed that are not in `allowed` (QCLI-270). `only()`
 * collapses this to a boolean, which is enough to reject a call but not
 * enough to say why: every one of `only()`'s call sites paired a failed
 * check with one fixed usage sentence regardless of which flag actually
 * caused it, so a caller who supplied a valid reference and a fully-formed
 * actor was still told the reference or actor was missing (`task complete
 * --final-summary ...` was the reported case). `usageFailure` below reads
 * this to name the actual flag instead.
 */
function unknownFlags(
  parsed: NonNullable<ReturnType<typeof flags>>,
  allowed: readonly string[],
): string[] {
  return [...parsed.values.keys()].filter((flag) => !allowed.includes(flag));
}

/**
 * Shared usage-failure formatter for the `!parsed || !only(parsed, allowed)`
 * idiom repeated across this file's command dispatch (QCLI-270). When the
 * rejection is caused by one or more flags outside `allowed`, names them
 * explicitly instead of falling back to `fallback` -- the generic sentence
 * every call site used to hardcode regardless of cause, which reads as a
 * missing reference or actor even when both were supplied correctly and the
 * real problem was an unrecognized flag. Any other rejection reason (a
 * missing reference, an unparseable argument list, a flag-less command given
 * something it does not accept at all) still gets `fallback`, since there is
 * no flag to name.
 *
 * QCLI-282 extended this to the positive-gate action dispatchers (`migration
 * backlog`, `milestone`/`decision`, and `draft`) that an earlier revision of
 * this note described as a structural gap. Each of their per-action branches
 * now checks `only()` inside its own branch -- after the action name and its
 * required reference or positional have matched -- and calls this helper
 * directly, so an unrecognized flag is named instead of cascading past every
 * branch to the shared bottom-of-group fallback. A missing reference or an
 * unknown action name still falls through to that fallback, since there is no
 * flag to name in those cases (QCLI-270's requirement, carried forward).
 */
function usageFailure(
  parsed: NonNullable<ReturnType<typeof flags>> | undefined,
  allowed: readonly string[],
  fallback: string,
): InvocationResult {
  const unknown = parsed ? unknownFlags(parsed, allowed) : [];
  if (unknown.length === 0) return failure("usage", fallback);
  const word = unknown.length === 1 ? "flag" : "flags";
  const accepted = allowed.length > 0 ? allowed.join(", ") : "--json, --plain";
  return failure(
    "usage",
    // QCLI-344: the discard sentence is the load-bearing half. The rejected
    // flag was already named first, but nothing said the VALID flags in the
    // same invocation did not apply either -- so an invocation pairing a bad
    // flag with `--check-ac` looked like a checkbox that silently failed to
    // check, rather than like a command that never ran.
    `Unrecognized ${word} ${unknown.join(", ")}. Nothing was written: the rest of this command was not applied either. Accepted flags: ${accepted}.`,
  );
}

/**
 * QCLI-353: refuses a flag-shaped first argument where a command takes a
 * positional title or id. Without this, `task create --title "x"` took
 * `--title` as the title, `"x"` then made the flag list unparseable, and
 * usageFailure had nothing to name. Returns undefined when `first` is fine.
 */
function flagShapedPositional(
  command: string,
  first: string | undefined,
  placeholder: string,
): InvocationResult | undefined {
  if (!first?.startsWith("--")) return undefined;
  return failure(
    "usage",
    `${COMMAND_NAME} ${command} takes the ${placeholder} as its first argument, but got the flag-shaped ${JSON.stringify(first)}. Nothing was run. Usage: ${COMMAND_NAME} ${command} <${placeholder}> [flags].`,
  );
}

/**
 * QCLI-283 / DEC-172 (4ak). `task create` and `task edit` spell the same list
 * fields differently: create sets a list WHOLESALE with `--label`/`--reference`
 * (and `--assignee`/`--dependency`/`--modified-file`/`--alias`), while edit
 * MUTATES it with the `--add-*`/`--remove-*` flags and, for labels, a wholesale
 * `--labels`. A caller moving from create to edit met the generic
 * "Unrecognized flag" failure from `usageFailure` below, which named the
 * offending flag but never the edit-side spelling that replaces it -- so the
 * create/edit split was silent.
 *
 * This maps each create-only spelling edit REFUSES to the edit-side flag(s) to
 * use instead. Deliberately a refusal, NOT an alias: an alias would widen the
 * public surface to paper over a naming split, while a precise refusal teaches
 * the right flag in one step. No key here becomes an accepted flag.
 */
const EDIT_FLAG_REDIRECTS: Readonly<Record<string, string>> = {
  "--label": "--labels (replace all), --add-label, or --remove-label",
  "--reference": "--add-reference or --remove-reference",
  // QCLI-484: the three create-only spellings that still fell through to the
  // generic refusal. Every key here is named in the `task edit` help, and the
  // help names no key this map does not hold.
  "--assignee": "--add-assignee or --remove-assignee",
  "--dependency": "--add-dependency or --remove-dependency",
  "--modified-file": "--add-modified-file or --remove-modified-file",
  // OTSK-691: edit gained --remove-alias, so the create-only --alias now
  // redirects to it (removal only; edit never adds or replaces aliases).
  "--alias":
    "--remove-alias (task edit removes aliases; it cannot add or replace them)",
};

/**
 * A usage failure naming the edit-side flag(s) to use in place of a create-only
 * spelling, or undefined when none such was passed (QCLI-283). Sits BEFORE the
 * generic `usageFailure`/`only()` check so the create/edit naming split is
 * named rather than the caller only being told the flag is unrecognized.
 */
function createSpellingFailure(
  parsed: NonNullable<ReturnType<typeof flags>>,
  allowed: readonly string[],
): InvocationResult | undefined {
  const offending = Object.keys(EDIT_FLAG_REDIRECTS).filter((flag) =>
    parsed.values.has(flag),
  );
  if (offending.length === 0) return undefined;
  const sentences = offending.map(
    (flag) =>
      `\`task edit\` does not accept ${flag}; that is \`task create\`'s spelling and \`task edit\` uses ${EDIT_FLAG_REDIRECTS[flag]} instead.`,
  );
  // QCLI-484 (AC4): the create-only spelling must not HIDE the other
  // unrecognized flags. Before this, returning here meant
  // `--label x --badflag y` named only `--label`, so a caller fixing that one
  // hit the generic refusal on the next run. Both are named in one refusal.
  //
  // A redirected spelling is NOT re-listed as "Unrecognized" (QCLI-484
  // round-1 review): every key of EDIT_FLAG_REDIRECTS is absent from
  // `allowed` by construction, so the generic list would name it a SECOND
  // time, contradicting the redirect sentence just emitted. The clause names
  // only the genuinely-unknown flags -- "every OTHER unrecognized flag" (AC4).
  const unknown = unknownFlags(parsed, allowed).filter(
    (flag) => !(flag in EDIT_FLAG_REDIRECTS),
  );
  const alsoUnrecognized =
    unknown.length === 0
      ? ""
      : ` Unrecognized ${unknown.length === 1 ? "flag" : "flags"} ${unknown.join(", ")}.`;
  return failure(
    "usage",
    `${sentences.join(" ")}${alsoUnrecognized} Nothing was written: the rest of this command was not applied either.`,
  );
}

/** Resolves the bare `quest agents` command's persisted skill-source setting.
 * An uninitialized workspace (no `quest init` yet) defaults to today's
 * behavior ("repo") rather than failing `agents --check` outright, since
 * that command has never required initialization. Any other read failure
 * (e.g. a malformed agents.skill_source value) still propagates. */
async function resolveAgentSkillSource(cwd: string): Promise<AgentSkillSource> {
  try {
    const configuration = await resolveWorkspaceConfiguration(
      createWorkspacePort(),
      cwd,
    );
    return configuration.agentSkillSource ?? "repo";
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "not_initialized")
      return "repo";
    throw error;
  }
}

function stringValue(
  parsed: NonNullable<ReturnType<typeof flags>>,
  name: string,
): string[] | undefined {
  const value = one(parsed, name);
  if (value === undefined) return undefined;
  try {
    const parsedValue: unknown = JSON.parse(value);
    if (
      !Array.isArray(parsedValue) ||
      !parsedValue.every((item) => typeof item === "string")
    )
      throw new Error("not a string array");
    return parsedValue;
  } catch {
    throw new FlagUsageError(`${name} must be a JSON array of strings.`);
  }
}

function checkListValue(
  parsed: NonNullable<ReturnType<typeof flags>>,
  name: string,
): (string | { index: number; text: string; checked: boolean })[] | undefined {
  const value = one(parsed, name);
  if (value === undefined) return undefined;
  try {
    const parsedValue: unknown = JSON.parse(value);
    const items = parsedValue as readonly unknown[];
    if (
      !Array.isArray(parsedValue) ||
      !items.every(
        (item) =>
          typeof item === "string" ||
          (!!item &&
            typeof item === "object" &&
            Number.isInteger((item as Record<string, unknown>).index) &&
            ((item as Record<string, unknown>).index as number) >= 0 &&
            typeof (item as Record<string, unknown>).text === "string" &&
            typeof (item as Record<string, unknown>).checked === "boolean"),
      )
    )
      throw new Error("not a check list");
    // OTSK-738: only the known fields of a typed item are stored. A shown
    // record carries the presentation-only `position`, and passing shown
    // criteria back must not persist it -- or any other key the caller typed.
    return items.map((item) =>
      typeof item === "string"
        ? item
        : {
            index: (item as { index: number }).index,
            text: (item as { text: string }).text,
            checked: (item as { checked: boolean }).checked,
          },
    ) as (string | { index: number; text: string; checked: boolean })[];
  } catch {
    throw new FlagUsageError(
      `${name} must be a JSON array of strings or {index,text,checked} items.`,
    );
  }
}

/**
 * Parses repeatable 1-based checklist positions (QCLI-138). Anything that is
 * not a positive integer is a usage error here rather than a silent no-op, so
 * `--check-ac 0` or `--check-ac two` never quietly leaves the box unchecked.
 */
function indexListValue(
  parsed: NonNullable<ReturnType<typeof flags>>,
  name: string,
): number[] | undefined {
  const values = parsed.values.get(name);
  if (values === undefined) return undefined;
  return values.map((value) => {
    if (!/^[1-9][0-9]*$/.test(value))
      throw new FlagUsageError(`${name} must be a 1-based positive integer.`);
    const parsedValue = Number(value);
    if (!Number.isSafeInteger(parsedValue))
      throw new FlagUsageError(`${name} must be a 1-based positive integer.`);
    return parsedValue;
  });
}

function commentsValue(
  parsed: NonNullable<ReturnType<typeof flags>>,
  name: string,
):
  | { id: string; authorId: string; body: string; createdAt: string }[]
  | undefined {
  const value = one(parsed, name);
  if (value === undefined) return undefined;
  try {
    const parsedValue: unknown = JSON.parse(value);
    const items = parsedValue as readonly unknown[];
    if (
      !Array.isArray(parsedValue) ||
      !items.every(
        (item) =>
          !!item &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).id === "string" &&
          typeof (item as Record<string, unknown>).authorId === "string" &&
          typeof (item as Record<string, unknown>).body === "string" &&
          typeof (item as Record<string, unknown>).createdAt === "string",
      )
    )
      throw new Error("not a comment array");
    // OTSK-738: only the known fields of a typed comment are stored; keys the
    // caller typed alongside them are not. Stored extras return through the
    // fold, matched by id, never through this input.
    return items.map((item) => {
      const comment = item as Record<string, unknown>;
      return {
        id: comment.id,
        authorId: comment.authorId,
        body: comment.body,
        createdAt: comment.createdAt,
      };
    }) as {
      id: string;
      authorId: string;
      body: string;
      createdAt: string;
    }[];
  } catch {
    throw new FlagUsageError(
      `${name} must be a JSON array of {id,authorId,body,createdAt} comments.`,
    );
  }
}

function ordinalValue(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new FlagUsageError("--ordinal must be an integer.");
  return Number(value);
}

const TASK_LIST_SORT_FIELDS = [
  "id",
  "title",
  "status",
  "priority",
  "type",
  "ordinal",
  "createdAt",
  "updatedAt",
] as const;

/**
 * Splits a repeatable selection flag that also accepts one comma-separated
 * value, matching the tracker Quest is at parity with. Blank members are
 * dropped so a trailing comma is not a filter for the empty string.
 */
/**
 * QCLI-250: a fixed set of `task create`/`task edit` flags -- --label,
 * --doc, --alias, --assignee, --reference, --modified-file, --dependency,
 * their matching --add-.../--remove-... edit counterparts, and
 * --remove-comment -- take one raw value per flag occurrence; repeat the
 * flag for multiple values.
 * That is a DIFFERENT convention from --acceptance-criteria/--labels/--plan/
 * --notes, which take a single JSON-array-string occurrence instead. A
 * caller who reaches for the JSON-array form here by analogy previously got
 * silent corruption: the whole array-string was stored as one malformed
 * entry, with no error. These are id/path/name fields, so a value that
 * happens to parse as valid JSON is essentially never the caller's real
 * intent -- reject it loud instead of guessing which convention was meant.
 * Deliberately NOT applied to --add-plan/--remove-plan/--add-note/
 * --remove-note/--append-final-summary/--add-comment, nor to the checklist
 * appends --add-ac/--add-dod (OTSK-323): those are free-text fields where
 * genuine content starting with `[` is plausible, and --add-comment already
 * requires and validates a JSON payload.
 */
function rejectArrayLookingValue(
  flag: string,
  values: readonly string[] | undefined,
): void {
  for (const value of values ?? []) {
    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(value);
    } catch {
      continue;
    }
    if (Array.isArray(parsedValue))
      throw new FlagUsageError(
        `${flag} takes one value per occurrence, not a JSON array -- repeat the flag instead (e.g. ${flag} a ${flag} b).`,
      );
  }
}

function csvValues(
  parsed: NonNullable<ReturnType<typeof flags>>,
  name: string,
): string[] | undefined {
  const values = parsed.values.get(name);
  if (values === undefined) return undefined;
  const members = values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (members.length === 0)
    throw new FlagUsageError(`${name} requires at least one value.`);
  return members;
}

/**
 * Parses `--sort <field>[:asc|desc]`; default direction is ascending.
 *
 * The field set is a parameter because `--across-refs` sorts ENTRIES, and an
 * entry with several states has no single status, priority or createdAt to
 * sort by -- picking one state's would be the per-state merge policy the view
 * refuses to invent. The two id and title fields are the ones every entry
 * genuinely has.
 */
function sortValue(
  value: string | undefined,
  fields: readonly string[] = TASK_LIST_SORT_FIELDS,
): { readonly field: string; readonly direction: "asc" | "desc" } | undefined {
  if (value === undefined) return undefined;
  const [field, direction, ...rest] = value.split(":");
  if (
    rest.length > 0 ||
    !field ||
    !fields.includes(field) ||
    (direction !== undefined && direction !== "asc" && direction !== "desc")
  )
    throw new FlagUsageError(
      `--sort must be one of ${fields.join(", ")}, optionally suffixed with :asc or :desc.`,
    );
  return { field, direction: direction === "desc" ? "desc" : "asc" };
}

/** QCLI-417: the entry-level sorts `task list --across-refs` accepts. */
const ACROSS_REFS_SORT_FIELDS = ["id", "title"] as const;

/** Shared by every flag whose value must be a strictly positive integer (`--limit`). */
function positiveIntegerValue(
  value: string | undefined,
  flagName: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new FlagUsageError(`${flagName} must be a positive integer.`);
  return Number(value);
}

function limitValue(value: string | undefined): number | undefined {
  return positiveIntegerValue(value, "--limit");
}

/**
 * QCLI-312: `0` is a real, useful value for a cap -- "read the record but none
 * of its notes" -- so `--max-notes` uses a NON-NEGATIVE grammar where
 * `--limit` keeps the strictly-positive one. Loosening `--limit` to admit 0
 * would be a silent change to what `--limit 0` means on every listing.
 */
function nonNegativeIntegerValue(
  value: string | undefined,
  flagName: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new FlagUsageError(`${flagName} must be a non-negative integer.`);
  return Number(value);
}

/**
 * QCLI-276 / QCLI-312: caps `task view`'s `implementationNotes` to the most
 * recent N entries. Accepts 0 (empty notes array, notesOmitted = the full
 * count) as well as a positive count; a distinct helper so the error message
 * names `--max-notes`.
 */
function maxNotesValue(value: string | undefined): number | undefined {
  return nonNegativeIntegerValue(value, "--max-notes");
}

/**
 * QCLI-312 / DEC-161: the ONE projection mechanism, `--fields`.
 *
 * Parses a comma-separated list of TOP-LEVEL field names and validates each
 * against the command's DECLARED field set -- the same list `quest manifest
 * --json` advertises for that command, so the valid-names list cannot drift
 * from the contract. Parameterized by `validFields` so QCLI-291 can apply the
 * identical flag to `task view` against ITS declared fields with the same
 * parsing and the same error.
 *
 * Returns the names in the order the caller gave them (the order is the
 * caller's: `--plain` renders the columns in it). An unknown name -- including
 * an empty segment from a trailing or doubled comma -- is a USAGE error whose
 * message LISTS the valid names, so a typo names its remedy instead of landing
 * as an empty column.
 */
function fieldsValue(
  value: string | undefined,
  validFields: readonly string[],
  flagName: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const named = value.split(",");
  const unknown = named.filter((field) => !validFields.includes(field));
  if (unknown.length > 0)
    throw new FlagUsageError(
      `${flagName} got ${unknown.map((field) => JSON.stringify(field)).join(", ")}, which ${unknown.length === 1 ? "is not a field" : "are not fields"} of this command. Valid fields: ${validFields.join(", ")}.`,
    );
  return named;
}

/**
 * QCLI-462 / DEC-161 (k): the ONE `--fields` projection, shared by `task list`
 * and `task view` so the bound-marker rule is a single code path.
 *
 * The projection is the named fields in the caller's order; a named-but-absent
 * key is emitted as `null` with the key PRESENT, never dropped (a dropped key
 * is indistinguishable from a field the caller never asked for, so the key SET
 * would no longer be the named set).
 *
 * On top of that, each BOUND marker whose BOUNDED FIELD is among the named
 * fields is copied from the source into the result, BESIDE the projected keys,
 * under the marker key's own name -- a bound the caller asked to see must not
 * vanish just because its field was projected. When the bounded field is NOT
 * named, nothing the caller asked for was cut, so no marker is emitted; and
 * when the source does not carry the marker, none is invented.
 *
 * `boundMarkers` maps a bounded field name to its omission-marker key, e.g.
 * `{ implementationNotes: "notesOmitted" }`. `task list` has no field-level
 * bound -- its `--limit` bounds the ARRAY of records, not a field -- so it
 * passes none, and its projected output stays exactly the named keys.
 */
function projectFields(
  source: Readonly<Record<string, unknown>>,
  fields: readonly string[],
  boundMarkers: Readonly<Record<string, string>> = {},
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of fields) projected[field] = source[field] ?? null;
  for (const [boundedField, markerKey] of Object.entries(boundMarkers))
    if (fields.includes(boundedField) && Object.hasOwn(source, markerKey))
      projected[markerKey] = source[markerKey];
  return projected;
}

/** The DECLARED field set `quest manifest --json` advertises for a command
 * (QCLI-312). `fieldsValue` validates `--fields` against exactly this list. */
function declaredFields(command: string): readonly string[] {
  return (
    commandManifest.commands.find((entry) => entry.name === command)?.fields ??
    []
  );
}

/**
 * QCLI-297: the milestone half of the removal vocabulary. `--remove-task`
 * reaches this function, NOT `foldEditPatch`'s `mergeList`, so fixing
 * edit-patch.ts alone would leave `milestone edit --remove-task NO-SUCH-TASK`
 * silently succeeding with an unchanged membership and the whole suite green.
 * Found by asking which OTHER command shares the vocabulary rather than by
 * re-reading the reported one; the rule is the same rule, so the error is the
 * same error rather than a milestone-shaped copy of it.
 */
function updatedMilestoneTaskIds(
  current: readonly string[],
  parsed: NonNullable<ReturnType<typeof flags>>,
  milestoneId: string,
): readonly string[] {
  const replacement = parsed.values.get("--replace-task");
  const additions = parsed.values.get("--add-task") ?? [];
  const removals = parsed.values.get("--remove-task") ?? [];
  if (replacement && (additions.length > 0 || removals.length > 0))
    throw new FlagUsageError(
      "--replace-task cannot be combined with --add-task or --remove-task.",
    );
  const removed = new Set(removals);
  if (additions.some((taskId) => removed.has(taskId)))
    throw new FlagUsageError(
      "--add-task and --remove-task cannot name the same task.",
    );
  // A replacement supersedes the membership outright, and --replace-task is
  // already exclusive with --remove-task above, so `current` is always the
  // list the removal is addressed against.
  const unmatched = [...new Set(removals)].filter(
    (taskId) => !current.includes(taskId),
  );
  if (unmatched.length > 0)
    throw new RemovalValueNotFoundError(
      milestoneId,
      "--remove-task",
      unmatched,
    );
  const result: string[] = [];
  const add = (taskId: string) => {
    if (!result.includes(taskId)) result.push(taskId);
  };
  for (const taskId of replacement ?? current) add(taskId);
  if (!replacement) {
    for (const taskId of additions) add(taskId);
    return result.filter((taskId) => !removed.has(taskId));
  }
  return result;
}

async function createTaskReader(
  root: string,
  /** OTSK-742: given for a read command only; without it the read is strict. */
  partial?: RecordSink,
): Promise<LocalTaskRepository> {
  return new LocalTaskRepository(
    join(root, await resolveActiveDataDirectory(root), "tasks"),
    undefined,
    partial,
  );
}

/**
 * OTSK-742: adds what a read command's partial reads met to its answer: the
 * `recordProblems` key or the footer, the warning or the exit code 6.
 */
function withRecordProblems(
  result: InvocationResult,
  report: RecordReport,
  json: boolean,
): InvocationResult & { readonly quiet?: boolean } {
  // A healthy record of the wanted id does not stand in for a broken one.
  const wanted = report.wanted(result.exitCode === 0);
  if (wanted.length > 0 && result.exitCode !== exitCodeFor("usage")) {
    const refusal = unreadableRefusal(wanted, { allowed: report.allowed });
    return failure("validation", refusal.message, {
      hint: refusal.hint,
      input: refusal.input,
    });
  }
  if (result.exitCode !== 0) {
    const files = report.problems()?.files ?? [];
    if (result.exitCode !== exitCodeFor("not_found") || files.length === 0)
      return result;
    const error = JSON.parse(result.stderr) as { hint?: string };
    const hint = `These files can't be read: ${files.join(", ")}.`;
    return {
      ...result,
      stderr: `${JSON.stringify({ ...error, hint: error.hint ? `${error.hint} ${hint}` : hint })}\n`,
    };
  }
  const found = report.problems();
  if (!found) return result;
  let stdout = `${result.stdout}${found.footer}`;
  if (json) {
    // The key goes after `data` and its neighbours; `principal` stays last.
    const { principal, ...rest } = JSON.parse(result.stdout) as Record<
      string,
      unknown
    >;
    stdout = `${JSON.stringify({ ...rest, recordProblems: found.recordProblems, principal })}\n`;
  }
  if (found.failure)
    return {
      ...failure("validation", found.failure.message, {
        hint: found.failure.hint,
        input: found.failure.input,
      }),
      stdout,
      quiet: true,
    };
  if (report.scope.kind === "doctor") return { ...result, stdout };
  return {
    ...result,
    stdout,
    stderr: `${result.stderr}${found.warning}\n`,
  };
}

async function taskStoreRoot(): Promise<string> {
  const override = taskStoreOverride();
  if (override !== undefined) return override;
  return (
    await resolveInitializedWorkspace(createWorkspacePort(), process.cwd())
  ).worktreePath;
}

/**
 * QCLI-495 (DEC-179 part 1): the repository's COMMON git dir, which every
 * worktree of it shares and which is therefore where the id-allocation lock
 * and reservation ledger live. Null in exactly one case, which has no such
 * dir: an `OPUM_TASKS_TASK_STORE` override, which names a raw store and no
 * workspace to inspect. A null here is what makes allocation fall back to the
 * working-tree-only behaviour DEC-179 requires it to keep. A `.quest` with no
 * Git repository behind it is NOT a second null: resolving the workspace
 * throws `WorkspaceError` (local-workspaces.ts), so it never reaches the
 * allocator, and that error is deliberately not caught below.
 */
async function workspaceCommonDirectory(): Promise<string | null> {
  if (taskStoreOverride() !== undefined) return null;
  // Not caught: taskStoreRoot() has already resolved this workspace for the
  // same invocation, so a failure here is a failed read, and answering null
  // would run the create with no lock, no ledger and no worktree scan -- the
  // pre-fix allocator, silently, inside a real repository (round 2, NEW 3).
  return (
    await resolveInitializedWorkspace(createWorkspacePort(), process.cwd())
  ).commonDirectory;
}

/**
 * QCLI-495: a create allocates an id only when the caller did not name one. An
 * explicit `--id` takes no lock, writes no ledger entry and can therefore
 * report no stale-lock break -- so the two cases are folded into one value a
 * call site cannot take half of, and `allocate` is not even called for an
 * explicit id (allocating one would burn a ledger entry on an id nobody is
 * going to use).
 */
async function idForCreate(
  explicitId: string | undefined,
  allocate: () => Promise<IdAllocation>,
): Promise<IdAllocation> {
  return explicitId === undefined
    ? await allocate()
    : { id: explicitId, brokeStaleLock: false, lockPath: null };
}

/** QCLI-495 AC 5: a run that found its allocation lock abandoned SAYS so.
 * The `Warning: ` prefix is DEC-1's shape, which the shared result contract's
 * stderr-silence check already tolerates on a success envelope. */
function withAllocationNotice(
  result: InvocationResult,
  allocation: {
    readonly brokeStaleLock: boolean;
    readonly lockPath: string | null;
  },
): InvocationResult {
  if (!allocation.brokeStaleLock) return result;
  return {
    ...result,
    stderr: `${result.stderr}Warning: broke a stale id allocation lock at ${allocation.lockPath} -- its holder pid is gone and the lock was older than 30s.\n`,
  };
}

function actor(parsed: NonNullable<ReturnType<typeof flags>>) {
  const id = one(parsed, "--actor");
  const kind = one(parsed, "--actor-kind");
  if (kind !== undefined && kind !== "human" && kind !== "delegated-agent")
    throw new FlagUsageError(
      `--actor-kind "${kind}" is not a valid actor kind. Use "human" or "delegated-agent".`,
    );
  if (!id || kind === undefined) return undefined;
  const accountableHumanId = one(parsed, "--accountable-human");
  if (kind === "delegated-agent" && !accountableHumanId) return undefined;
  return {
    id,
    kind,
    ...(accountableHumanId ? { accountableHumanId } : {}),
  } as const;
}

/** The same, for drafts. An archived draft keeps its id, so allocation has
 * to see `archive/drafts` too -- the same reason `nextPlanningId` lists
 * archived milestones. QCLI-290. */
const DRAFT_RECORD_SUBDIRECTORIES = ["drafts", "archive/drafts"];

/**
 * QCLI-279: the working tree only shows what THIS ref's `.quest/tasks`
 * happens to contain. A sibling branch carrying an unmerged task record, or
 * a detached HEAD sitting behind a branch that has since moved, both hide a
 * higher id from a scan of the working tree alone -- and allocating from the
 * tree alone then mints a silent duplicate (reproduced three times on this
 * task's own filing; see its implementation notes). Local refs are cheap to
 * check -- a tree listing per ref, not a history walk -- and this covers
 * every reproduced trigger, because the branch or tag that actually carries
 * the newer record is always among them.
 *
 * Degrades to 0 wherever `root` is not a Git working directory, or Git is
 * not installed at all: `listRefs`/`listFiles` return `[]` for a non-zero
 * Git exit (same defensive contract `local-git.ts` already keeps
 * everywhere else), and the outer try/catch below also covers a Git binary
 * that cannot be spawned in the first place -- the same broad-catch shape
 * `createTaskBindingModel` (composition.ts) already uses around its own
 * `readRevision("HEAD")` call for exactly this reason. Either way, a plain
 * (non-Git) `.quest` directory keeps today's local-only behavior exactly.
 */
async function idsOnOtherRefs(
  git: ReturnType<typeof createGitPort>,
  root: string,
  marker: string,
  subdirectories: readonly string[],
): Promise<readonly string[]> {
  try {
    const refs = await git.listRefs(root);
    const filesByRef = await Promise.all(
      refs.map(async (ref) => {
        // OTSK-601: each ref carries its own layout.
        const directory = await dataDirectoryAtRevision(git, root, ref);
        const filesBySubdirectory = await Promise.all(
          subdirectories.map((subdirectory) =>
            git.listFiles(root, ref, `${directory}/${subdirectory}`),
          ),
        );
        return filesBySubdirectory.flat();
      }),
    );
    const ids: string[] = [];
    for (const file of filesByRef.flat()) {
      const name = file.slice(file.lastIndexOf("/") + 1);
      if (!name.startsWith(marker) || !name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      const numeric = Number(id.slice(marker.length));
      if (Number.isSafeInteger(numeric)) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

async function nextTaskId(
  tasks: TaskService,
  prefix: string,
  git: ReturnType<typeof createGitPort>,
  root: string,
  commonDirectory: string | null,
): Promise<IdAllocation> {
  const marker = `${prefix}-`;
  // Only this prefix's own family can advance the counter: a foreign-prefixed
  // id (an imported record, or a workspace whose prefix changed) must never
  // perturb the sequence. QCLI-495 moved that filter into `allocateId`, where
  // it is applied to every source at once; this checkout now contributes its
  // own ids and the refs' ids, and nothing else.
  return allocateId({
    git,
    worktreeRoot: root,
    commonDirectory,
    marker,
    family: "task",
    recordDirectories: TASK_LOCATIONS,
    visibleIds: [
      ...(await tasks.listIncludingRetained()).map((task) => task.id),
      ...(await idsOnOtherRefs(git, root, marker, TASK_LOCATIONS)),
    ],
  });
}

/**
 * QCLI-265: draft reads carry the draft's own fields with `location` inline,
 * the shape `task view`/`task list` already use for `path`. They used to be
 * the repository's `{draft, location}` pair, which made `draft view` the only
 * read in the CLI where the record was not the payload.
 *
 * `location` is kept under that name rather than renamed to `path` on purpose:
 * it is the field drafts already exposed, it is what `--include-archived`
 * callers distinguish on, and a rename would be a second break for no gain.
 */
function flattenLocatedDraft(
  located: LocatedDraft,
): LocatedDraft["draft"] & { readonly location: LocatedDraft["location"] } {
  return { ...located.draft, location: located.location };
}

/** OTSK-738: `location` is computed for draft list and view, so a field of that
 * name from the file is not shown in the reply to a write either. */
function shownDraft(record: LocatedDraft["draft"]) {
  const { location: _location, ...shown } = record as typeof record & {
    readonly location?: unknown;
  };
  return cleanRecordForDisplay(shown, "draft");
}

/**
 * QCLI-290: drafts carry the identical collision shape {@link nextTaskId}
 * was fixed for in QCLI-279, and are storage-identical to tasks -- one
 * record per file, the id in the file name -- so they reuse the same
 * filename scan against a different subdirectory set. The subdirectory set
 * is passed rather than defaulted so that which family a scan walks is
 * visible where it is called, not inherited from a constant three hundred
 * lines away.
 */
async function nextDraftId(
  tasks: TaskService,
  git: ReturnType<typeof createGitPort>,
  root: string,
  commonDirectory: string | null,
): Promise<IdAllocation> {
  const marker = "D-";
  // Same rule as nextTaskId: only this family's own ids advance the counter,
  // so an imported or foreign-prefixed record cannot perturb it -- and the
  // filter lives in `allocateId` for both families, once.
  return allocateId({
    git,
    worktreeRoot: root,
    commonDirectory,
    marker,
    family: "draft",
    recordDirectories: DRAFT_RECORD_SUBDIRECTORIES,
    visibleIds: [
      ...(await tasks.listDrafts(true)).map((record) => record.draft.id),
      ...(await idsOnOtherRefs(git, root, marker, DRAFT_RECORD_SUBDIRECTORIES)),
    ],
  });
}

/** QCLI-445: a question record is one file per id (`.quest/questions/Q-N.json`),
 * storage-identical to a draft, so id allocation reuses the same refs-aware
 * filename scan against this family's own directory. */
const QUESTION_RECORD_SUBDIRECTORIES = ["questions"];

/** `question view`'s record, with the revision `--if-revision` takes. */
function questionViewData(
  record: Awaited<ReturnType<QuestionService["view"]>>,
) {
  return {
    ...cleanRecordForDisplay(record, "question"),
    revision: questionRevision(record),
  };
}

async function nextQuestionId(
  questions: QuestionService,
  git: ReturnType<typeof createGitPort>,
  root: string,
  commonDirectory: string | null,
): Promise<IdAllocation> {
  const marker = "Q-";
  return allocateId({
    git,
    worktreeRoot: root,
    commonDirectory,
    marker,
    family: "question",
    recordDirectories: QUESTION_RECORD_SUBDIRECTORIES,
    visibleIds: [
      ...(await questions.list()).map((record) => record.id),
      ...(await idsOnOtherRefs(
        git,
        root,
        marker,
        QUESTION_RECORD_SUBDIRECTORIES,
      )),
    ],
  });
}

/** QCLI-445: parses one `--option <key>=<label>:<description>` value into the
 * record's option shape. The key is everything before the first `=`, the label
 * everything before the first `:` after it, and the description the rest. */
function parseQuestionOption(value: string): {
  readonly key: string;
  readonly label: string;
  readonly description: string;
} {
  const equals = value.indexOf("=");
  const colon = value.indexOf(":", equals + 1);
  if (equals <= 0 || colon <= equals + 1) {
    throw new FlagUsageError(
      `--option expects <key>=<label>:<description>, but got ${JSON.stringify(value)}.`,
    );
  }
  return {
    key: value.slice(0, equals),
    label: value.slice(equals + 1, colon),
    description: value.slice(colon + 1),
  };
}

/** Asks one question on the real terminal and returns the trimmed answer, or
 * defaultValue when the answer is empty. Swapped out in tests. */
async function readlinePrompt(
  question: string,
  defaultValue: string,
): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [${defaultValue}]: `);
    return answer.trim() || defaultValue;
  } finally {
    rl.close();
  }
}

export interface InitWizardInstructionFileOption {
  readonly label: string;
  readonly value: AgentInstructionTarget;
}

export interface InitWizardPrompts {
  readonly text: (question: string, defaultValue: string) => Promise<string>;
  /** Returns the selected targets, or undefined if the user cancelled
   * (Ctrl+C) -- distinct from an empty array, which is a deliberate "write
   * nothing" answer and not a cancellation. */
  readonly selectInstructionFiles: (
    options: readonly InitWizardInstructionFileOption[],
  ) => Promise<readonly AgentInstructionTarget[] | undefined>;
}

export interface InitWizardAnswers {
  readonly name: string;
  readonly taskIdPrefix: string;
  readonly targets: readonly AgentInstructionTarget[];
}

/**
 * QCLI-255: a single multi-select replaces the prior yes/no question chain
 * (QCLI-254's "write instructions?" then "claude or codex?"), matching the
 * user's direct request and Backlog.md's reference shape -- agreed with
 * lore-cli so quest init and lore init present the same interaction on the
 * same question, which is the asymmetry the user actually noticed. Nothing
 * is pre-checked (reversing this task's own initial pre-check-claude
 * choice, per the orchestrator): the user's own wording was "they can
 * select and install the ones they want" -- active selection, not
 * deselection. A bare Enter writes nothing, matching lore-cli's parallel
 * reversal of its own pre-select-all default.
 *
 * Returns undefined when the user cancels -- the caller must not treat that
 * as "select nothing" and must not create a partial workspace.
 *
 * The interactive quest init question set, isolated from real readline/TTY
 * so it can run against a fake prompt in tests.
 */
export async function runInitWizard(
  defaultName: string,
  prompts: InitWizardPrompts,
): Promise<InitWizardAnswers | undefined> {
  const name = await prompts.text("Project name", defaultName);
  const taskIdPrefix =
    (await prompts.text("Task ID prefix", "T")).trim() || "T";
  const targets = await prompts.selectInstructionFiles([
    { label: "CLAUDE.md — Claude Code", value: "claude" },
    {
      label:
        "AGENTS.md — Codex, Cursor, Zed, Warp, Aider, RooCode, OpenCode, pi, and other AGENTS.md-reading tools (Antigravity also reads this as an alternative to GEMINI.md)",
      value: "codex",
    },
    {
      label: "GEMINI.md — Google Antigravity, Gemini CLI",
      value: "antigravity",
    },
  ]);
  if (targets === undefined) return undefined;
  return { name, taskIdPrefix, targets };
}

/** Real multiselect prompt via @clack/prompts, wired to the wizard's
 * selectInstructionFiles seam. Isolated here (rather than inline at the call
 * site) so the cancel/message wiring is exercised by nothing but a real
 * terminal, matching readlinePrompt's separation from runInitWizard. */
async function clackSelectInstructionFiles(
  options: readonly InitWizardInstructionFileOption[],
): Promise<readonly AgentInstructionTarget[] | undefined> {
  const clack = await import("@clack/prompts");
  // QCLI-255 reversal: nothing pre-checked. The user's own wording was
  // "they can select and install the ones they want" -- active selection,
  // not deselection. Pre-checking anything (even one, even just claude)
  // inverts that into "here is what you are getting, remove what you do
  // not want", the same shape as the original complaint this task was
  // filed to fix. A bare Enter now writes nothing, an already-tested,
  // legitimate outcome under required: false. Matches lore-cli's parallel
  // reversal of its own pre-select-all default, coordinated directly.
  const result = await clack.multiselect({
    message: "Select instruction files to write (space toggles, enter accepts)",
    options: options.map((option) => ({
      label: option.label,
      value: option.value,
    })),
    required: false,
  });
  if (clack.isCancel(result)) {
    clack.cancel("Cancelled.");
    return undefined;
  }
  // multiselect's declared return type is `Value[] | symbol` (generic
  // symbol, not `typeof CANCEL_SYMBOL`), so isCancel's type guard narrows
  // the cancel branch but not this one -- the cast is safe because clack's
  // own contract is that a multiselect resolves to exactly the array or the
  // cancel symbol, never any other symbol.
  return result as AgentInstructionTarget[];
}

export interface InitInstructionsWriteResult {
  readonly instructions?: AgentInstructionCheck;
  readonly instructionsByTarget?: Readonly<
    Record<string, AgentInstructionCheck>
  >;
  readonly skill?: AgentInstructionCheck;
  /** QCLI-543: additive, present only when MORE THAN ONE skill file was
   * written (a codex+claude selection), keyed by repository-relative path.
   * `skill` keeps its single-object shape for every one-file caller. */
  readonly skillsByPath?: Readonly<Record<string, AgentInstructionCheck>>;
}

/**
 * QCLI-255: extracted so the multi-target write path is directly testable
 * with a real temp directory -- it is only reachable through the
 * interactive wizard, which needs a live TTY the CLI-process test harness
 * cannot provide.
 *
 * `interactiveTargets` is set only by the wizard (undefined means "the
 * scripted --target/--agent-instructions path"). The scripted path and an
 * interactive selection of exactly one file both keep the original
 * single-object `instructions` shape, byte-identical to before QCLI-255 --
 * every existing --target caller is unaffected. Only an interactive
 * selection of two files (only reachable through the wizard; --target
 * accepts one value) uses the additive `instructionsByTarget` field.
 */
export async function writeInitInstructions(
  agentInstructionPort: Parameters<typeof updateQuestAgentInstructions>[0],
  interactiveTargets: readonly AgentInstructionTarget[] | undefined,
  scriptedTarget: AgentInstructionTarget | undefined,
  agentSkillSource: AgentSkillSource | undefined,
): Promise<InitInstructionsWriteResult> {
  let instructions: AgentInstructionCheck | undefined;
  let instructionsByTarget: Record<string, AgentInstructionCheck> | undefined;
  if (interactiveTargets !== undefined && interactiveTargets.length > 1) {
    const written: Record<string, AgentInstructionCheck> = {};
    for (const perTarget of interactiveTargets)
      written[perTarget] = await updateQuestAgentInstructions(
        agentInstructionPort,
        agentInstructionPathForTarget(perTarget),
        perTarget,
      );
    instructionsByTarget = written;
  } else {
    const resolvedTarget = interactiveTargets?.[0] ?? scriptedTarget;
    instructions = await updateQuestAgentInstructions(
      agentInstructionPort,
      agentInstructionPathForTarget(resolvedTarget),
      resolvedTarget,
    );
  }
  // QCLI-254: "explicit beats config" holds only against a PERSISTED
  // agents.skillSource -- an --agent-instructions request overrides a prior
  // init's/reconfigure's saved opt-out. It does not extend to an explicit
  // --skill-source given on this SAME command line: that is explicit versus
  // explicit, not explicit versus config, and between two explicit
  // instructions in the same breath the more specific one wins. "Do not
  // generate a skill here" is more specific than "set up agent
  // instructions", so skip the write. QCLI-309: "none" skips for the same
  // reason "plugin" does -- both declare this repository generates no skill
  // file, and they differ only in what they assert ships instead.
  //
  // QCLI-543 (ODOC-556): the skill is no longer target-independent. A codex
  // target or an antigravity target writes it where Codex reads repository
  // skills (.agents/skills, one shared file), a claude target keeps
  // .claude/skills, and a claude+codex/antigravity selection writes both.
  // Never .claude/ for a codex-only or antigravity-only target.
  let skill: AgentInstructionCheck | undefined;
  let skillsByPath: Record<string, AgentInstructionCheck> | undefined;
  if (
    agentSkillSource === undefined ||
    generatesQuestSkillFile(agentSkillSource)
  ) {
    const selected: readonly AgentInstructionTarget[] =
      interactiveTargets !== undefined && interactiveTargets.length > 0
        ? interactiveTargets
        : [scriptedTarget ?? "codex"];
    const paths = questSkillPathsForTargets(selected);
    const written: Record<string, AgentInstructionCheck> = {};
    for (const path of paths)
      written[path] = await updateQuestSkillFile(agentInstructionPort, path);
    skill = written[paths[0] as string];
    if (paths.length > 1) skillsByPath = written;
  }
  return { instructions, instructionsByTarget, skill, skillsByPath };
}

/**
 * QCLI-290: the planning half of the same collision, and the half that
 * actually fired -- two sessions independently minted `DEC-3` on
 * 2026-09-14 from branches neither of which carried the other's record.
 *
 * It needs its own mechanism, and that is the whole reason this is not a
 * two-line change. {@link idsOnOtherRefs} finds ids by reading
 * FILE NAMES, which works only because tasks and drafts are stored one
 * record per file. Milestones and decisions share a single
 * `.quest/planning.json`, so a filename scan over that path matches one
 * file called `planning.json`, matches no marker, and returns 0 -- and 0 is
 * indistinguishable from "no other ref carries a higher id". Pointing the
 * existing helper at the planning directory would have produced a wrong
 * answer wearing the shape of a right one, with every test still green.
 *
 * So this reads CONTENT per ref instead, via the revision-pinned
 * `readBlob` the port already exposes. One Git invocation per ref, against
 * `for-each-ref` tips only -- never a history walk -- which is the same
 * bound the task-side scan keeps.
 *
 * Degrades to 0 on anything: no Git, no such path on that ref, malformed
 * JSON on some unrelated stale branch. A `.quest` directory that is not in
 * a Git working tree keeps exactly today's local-only behavior, and a
 * branch carrying a corrupt `planning.json` cannot wedge allocation on this
 * one.
 */
async function planningIdsOnOtherRefs(
  git: ReturnType<typeof createGitPort>,
  root: string,
  marker: string,
): Promise<readonly string[]> {
  try {
    const refs = await git.listRefs(root);
    const documents = await Promise.all(
      refs.map(async (ref) => {
        try {
          // OTSK-601: each ref carries its own layout.
          const directory = await dataDirectoryAtRevision(git, root, ref);
          return await git.readBlob(root, ref, `${directory}/planning.json`);
        } catch {
          return null;
        }
      }),
    );
    const ids: string[] = [];
    for (const document of documents) {
      if (document === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(document);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const record = parsed as Record<string, unknown>;
      // Milestones and decisions live in the SAME file, so the scan has to
      // filter by prefix rather than take the maximum of everything it
      // finds -- otherwise DEC-9 would advance the milestone counter.
      for (const key of ["milestones", "decisions"]) {
        const entries = record[key];
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          const id = (entry as { id?: unknown } | null)?.id;
          if (typeof id !== "string" || !id.startsWith(marker)) continue;
          const numeric = Number(id.slice(marker.length));
          if (Number.isSafeInteger(numeric)) ids.push(id);
        }
      }
    }
    return ids;
  } catch {
    return [];
  }
}

async function nextPlanningId(
  planning: PlanningService,
  prefix: "M" | "DEC",
  git: ReturnType<typeof createGitPort>,
  root: string,
  commonDirectory: string | null,
): Promise<IdAllocation> {
  const marker = `${prefix}-`;
  // Archived milestones keep their ids, so allocation must see them: listing
  // only the live ones would hand out an id that already exists.
  const records =
    prefix === "M"
      ? await planning.listMilestones(true)
      : await planning.listDecisions();
  return allocateId({
    git,
    worktreeRoot: root,
    commonDirectory,
    marker,
    family: prefix === "M" ? "milestone" : "decision",
    // Milestones and decisions live in `.quest/planning.json` rather than one
    // file per record, which is why this family is enumerated from a document
    // in the refs scan AND in the worktree scan -- the prefix filter travels
    // with the marker, or DEC-9 would advance the milestone counter.
    recordDirectories: null,
    visibleIds: [
      ...records.map((record) => record.id),
      ...(await planningIdsOnOtherRefs(git, root, marker)),
    ],
  });
}

/**
 * QCLI-261/QCLI-424's static duplicate-identity guidance. QCLI-429 (DEC-92 A)
 * appends one detected-shape sentence to it; the prose itself is unchanged.
 */
const DUPLICATE_IDENTITY_HINT = `Every ${COMMAND_NAME} command fails closed while a task or draft id exists under more than one of tasks/completed/archive/tasks (or drafts/archive/drafts). Two common causes. (1) A partial \`git add\` that staged a move's addition but not its deletion. (2) A lifecycle move (complete/archive) made on a branch and left uncommitted -- the tasks/<id>.json deletion unstaged or staged beside an untracked completed/<id>.json -- and then an operation that discards the tracked deletion (\`git switch -f\`, \`git reset --hard\`, \`git restore\`/\`git checkout\` of the data directory) while the untracked completed/ copy survives. ${COMPARE_DUPLICATES} -- ${COMMAND_NAME} cannot run any command to do this for you while the duplicate exists, so this is a sanctioned exception to editing the data directory by hand. For cause (2) the completed/ copy is the true current state, so removing the stale tasks/<id>.json is only half the recovery: land the move as well -- commit the deletion and the addition -- because removing the stale copy alone leaves the next restoring operation free to recreate the duplicate. ${KEEP_DIFFERENT_RECORDS}`;

/**
 * QCLI-429 (DEC-92 A): ONE sentence naming the branch-switch/restore shape --
 * "cause (2)" in the hint above -- when the listed copies match it: the
 * pre-move copy tracked at HEAD while the moved copy is untracked or newly
 * added. `readBlob` answering null at HEAD IS the untracked-or-newly-added
 * half (QCLI-424's feasibility note), so detection is one HEAD read per
 * listed path, and it runs only once the conflict is already known to exist.
 *
 * Prose only, by the decision: no envelope field is added, and the error
 * type, message and exit code are untouched. Degrades SILENTLY -- an
 * unreadable object, no Git, a path outside the workspace -- to the
 * unmodified hint, because a detection failure must never change what the
 * caller already acts on.
 */
async function duplicateIdentityShapeSentence(
  git: ReturnType<typeof createGitPort>,
  root: string,
  duplicates: readonly DuplicateIdentityRecord[],
): Promise<string> {
  try {
    const base = (root.endsWith("/") ? root : `${root}/`).replaceAll("\\", "/");
    // OTSK-601: the duplicate paths come from this checkout's active
    // directory, so the prefixes below follow it.
    const dataDirectory = await resolveActiveDataDirectory(root);
    const shaped: string[] = [];
    for (const duplicate of duplicates) {
      let preMoveAtHead = false;
      let movedMissingAtHead = false;
      for (const absolute of duplicate.paths) {
        const normalized = absolute.replaceAll("\\", "/");
        if (!normalized.startsWith(base)) continue;
        const workspaceRelative = normalized.slice(base.length);
        const isPreMove =
          workspaceRelative.startsWith(`${dataDirectory}/tasks/`) ||
          workspaceRelative.startsWith(`${dataDirectory}/drafts/`);
        const isMoved =
          workspaceRelative.startsWith(`${dataDirectory}/completed/`) ||
          workspaceRelative.startsWith(`${dataDirectory}/archive/`);
        if (!isPreMove && !isMoved) continue;
        const atHead =
          (await git.readBlob(root, "HEAD", workspaceRelative)) !== null;
        if (isPreMove && atHead) preMoveAtHead = true;
        if (isMoved && !atHead) movedMissingAtHead = true;
      }
      if (preMoveAtHead && movedMissingAtHead) shaped.push(duplicate.id);
    }
    if (shaped.length === 0) return "";
    return ` Detected shape for ${shaped.join(", ")}: the pre-move copy is tracked at HEAD while the moved copy is untracked or newly added -- this is cause (2), so the moved copy is the true current state and the move must be landed with the removal.`;
  } catch {
    return "";
  }
}

/** Structured graph-refusal facts travel on `RecordValidationError.details`;
 * only those three messages attach them, so anything else stays the plain
 * message-only shape it always was. */
function graphRefusalDetails(
  error: unknown,
): TaskGraphRefusalDetails | undefined {
  if (!(error instanceof RecordValidationError)) return undefined;
  const details: unknown = error.details;
  if (details === undefined || details === null || typeof details !== "object")
    return undefined;
  return details as TaskGraphRefusalDetails;
}

/** OTSK-691: the cycle names every task in it and the one deterministic edge
 * removal (`--remove-dependency` on an edge that exists in the cycle) that
 * breaks it. */
function dependencyCycleFailure(details: DependencyCycleDetails) {
  return {
    hint: `Dependency cycle among ${details.tasks.join(", ")}: ${details.cycle.join(" -> ")}. Remove one edge to break it: \`${COMMAND_NAME} task edit ${details.repair.taskId} --remove-dependency ${details.repair.dependencyId}\`.`,
    input: {
      tasks: details.tasks,
      cycle: details.cycle,
      repair: details.repair,
    },
  };
}

/** OTSK-691: a missing dependency/parent target is either a forward reference
 * the caller just proposed (create the target first) or a stored dangling edge
 * locking the workspace (remove the edge). The ids and field are always
 * echoed; QCLI-163's forward-reference wording stays for the proposed case. */
function dependencyTargetNotFoundFailure(
  details: DependencyTargetNotFoundDetails,
) {
  const { holderId, field, targetId, origin } = details;
  const input = { holderId, field, targetId, origin };
  if (origin === "proposed") {
    return {
      hint:
        field === "dependencies"
          ? `Task ${holderId} names missing dependency target ${JSON.stringify(targetId)}. The dependency/parent target must already exist -- forward references are not deferred. Create the target first with \`${COMMAND_NAME} task create\`, then set the edge: --dependency at creation, or \`${COMMAND_NAME} task edit ${holderId} --add-dependency ${targetId}\` afterward.`
          : `Task ${holderId} names missing parentId target ${JSON.stringify(targetId)}. The dependency/parent target must already exist -- forward references are not deferred. Create the target first with \`${COMMAND_NAME} task create\`, then set the edge: --parent at creation, or \`${COMMAND_NAME} task edit ${holderId} --parent ${targetId}\` afterward.`,
      input,
    };
  }
  if (field === "dependencies") {
    return {
      hint: `Task ${holderId} has a dangling dependency on missing task ${JSON.stringify(targetId)}. Repair the stored edge with \`${COMMAND_NAME} task edit ${holderId} --remove-dependency ${targetId}\`.`,
      input,
    };
  }
  return {
    hint: `Task ${holderId} has a dangling parentId naming missing task ${JSON.stringify(targetId)}. Repair the stored edge with \`${COMMAND_NAME} task edit ${holderId} --clear-parent\`.`,
    input,
  };
}

/** OTSK-691: an alias/key claim clash names both task ids, each task's STORED
 * spelling (alias uniqueness folds case; removal matches text exactly, so
 * both spellings must be visible), and the task holding the removable alias
 * (`aliasOwnerId`), with the one CLI repair command in `hint`:
 * `task edit <id> --remove-alias <alias>` (DEC-317 (a53)(ii)). A duplicated
 * canonical id is a different corruption an alias removal cannot fix, and
 * says so. */
function dependencyTargetAmbiguousFailure(
  details: DependencyTargetAmbiguousDetails,
) {
  const { key, alias, taskIds, kind, aliasOwnerId, claims } = details;
  const input = {
    key,
    alias,
    taskIds,
    kind,
    ...(aliasOwnerId === undefined ? {} : { aliasOwnerId }),
    ...(claims === undefined ? {} : { claims }),
  };
  if (kind === "duplicate-id") {
    return {
      hint: `Two task records share the canonical id ${taskIds.join(", ")} (identity key ${JSON.stringify(key)}). A canonical id is not an alias: \`--remove-alias\` cannot remove or change it. ${COMPARE_DUPLICATES}. ${KEEP_DIFFERENT_RECORDS}`,
      input,
    };
  }
  const described =
    claims
      ?.map(
        (claim) =>
          `${claim.taskId} (${claim.source === "id" ? "canonical id" : "alias"} ${JSON.stringify(claim.value)})`,
      )
      .join(" and ") ?? taskIds.join(" and ");
  const owner = aliasOwnerId ?? taskIds.at(-1) ?? taskIds[0] ?? "<id>";
  return {
    hint: `Tasks ${described} claim the same identity key ${JSON.stringify(key)}. Remove the duplicate alias with \`${COMMAND_NAME} task edit ${owner} --remove-alias ${JSON.stringify(alias)}\`. Removing only that alias leaves every canonical id resolvable.`,
    input,
  };
}

/** OTSK-691 (DEC-317 (a54)): re-read the committed store on the
 * dependency_target_ambiguous refusal path ONLY. A committed duplicate ALIAS
 * is settled graph corruption -- each record is written by atomic rename
 * under `.write.lock` with the revision CAS, so it cannot be a transient
 * point-in-time state -- and maps to exit 6 validation. Anything else keeps
 * the retryable exit-5 conflict byte-for-byte as before.
 *
 * A fresh-read `RecordDuplicateIdentityError` is deliberately NOT exit 6
 * (verdict-tasks113 B1): a lifecycle move writes its destination before it
 * removes its source, and `readAll()` takes no lock, so an auto-id create
 * racing a `task complete` can see a mid-move pair transiently. (a54) names
 * duplicate ALIAS only, and telling that caller to hand-remove a record that
 * is merely mid-move would be wrong and dangerous. */
async function committedDuplicateClaim(): Promise<
  DependencyTargetAmbiguousDetails | undefined
> {
  try {
    // OTSK-742: partial, so a broken record does not hide a real clash.
    const reader = await createTaskReader(await taskStoreRoot(), {
      add: () => {},
    });
    const snapshot = await reader.readAll();
    const records =
      snapshot.taskRecords ??
      snapshot.tasks.map((task) => ({ task, location: "tasks" as const }));
    return findCommittedDuplicateClaim(records.map((record) => record.task));
  } catch {
    return undefined;
  }
}

const GRAPH_RETRY_MESSAGE =
  "Task state changed concurrently; the operation was not applied.";
const GRAPH_RETRY_HINT = "Read the latest task state and retry the operation.";
const FORWARD_REFERENCE_HINT = `The dependency/parent target must already exist -- forward references are not deferred. Create the target first with \`${COMMAND_NAME} task create\`, then set the edge: --dependency/--parent at creation, or \`${COMMAND_NAME} task edit <id> --add-dependency <target-id>\` (or --parent <target-id>) afterward.`;

/** Executes the stable public tracker CLI against repository-local task storage. */
export async function runQuest(
  input: readonly string[],
  stdoutIsTty: boolean,
  stdinIsTty: boolean = process.stdin.isTTY === true,
  options: { readonly legacyWriteGuard?: boolean } = {},
): Promise<InvocationResult> {
  const state: InvocationNotices = {
    stderrNotice: null,
    stderrWarning: null,
  };
  let result = await runQuestInvocation(
    input,
    stdoutIsTty,
    stdinIsTty,
    options,
    state,
  );
  // OTSK-764: before the rest of stderr, so an error envelope stays last.
  const dropped = takeWorkNotices();
  if (dropped.length > 0)
    result = { ...result, stderr: `${dropped.join("\n")}\n${result.stderr}` };
  // OTSK-742: beside an incomplete list, the error is all of stderr.
  if (state.records) {
    // The settings start `git`, so only a problem loads them.
    if (state.records.broken().length > 0)
      state.records.allowed = (await state.allowedValues?.()) ?? {};
    const { quiet, ...reported } = withRecordProblems(
      result,
      state.records,
      input.includes("--json"),
    );
    result = reported;
    // OTSK-737: the both-folders warning follows a failed read, too.
    if (quiet && state.bothFolders === undefined) return result;
  }
  const json = input.includes("--json");
  if (state.bothFolders) {
    if (json) result = withBothFolders(result, state.bothFolders);
    // With --json, stderr of a failed read stays one JSON object.
    if (json && result.exitCode !== 0) return result;
  }
  // DEC-317 (a9): the both-present read notice goes to stderr, after anything
  // the command wrote there, and never to stdout.
  // OTSK-741: a warning goes first, so an error envelope stays the last line.
  const warned =
    state.stderrWarning === null
      ? result
      : { ...result, stderr: `${state.stderrWarning}\n${result.stderr}` };
  return state.stderrNotice === null
    ? warned
    : { ...warned, stderr: `${warned.stderr}${state.stderrNotice}\n` };
}

/** OTSK-737: `bothFolders` in a `--json` envelope, `principal` staying last;
 * not in an error or in the bare answer of `task binding`. */
function withBothFolders(
  result: InvocationResult,
  bothFolders: object,
): InvocationResult {
  if (result.stdout === "") return result;
  const answer = JSON.parse(result.stdout) as Record<string, unknown>;
  if (!("contractVersion" in answer && "data" in answer)) return result;
  const { principal, ...rest } = answer;
  return {
    ...result,
    stdout: `${JSON.stringify({ ...rest, bothFolders, principal })}\n`,
  };
}

interface InvocationNotices {
  bothFolders?: object;
  stderrNotice: string | null;
  stderrWarning: string | null;
  /** OTSK-742: what a read command's partial reads met. */
  records?: RecordReport;
  /** The project's fixed lists, for messages about broken records. */
  allowedValues?: () => Promise<AllowedValues>;
}

async function runQuestInvocation(
  input: readonly string[],
  stdoutIsTty: boolean,
  stdinIsTty: boolean,
  options: { readonly legacyWriteGuard?: boolean },
  state: InvocationNotices,
): Promise<InvocationResult> {
  try {
    // OTSK-594: the alias launcher's marker, consumed before anything reads
    // argv. See src/application/legacy-alias.ts for what it does and does not
    // guarantee.
    const { legacy, argv: unmarkedInput } = consumeLegacyMarker(input);
    const resolvedModes = resolveOutputModes(unmarkedInput);
    const arguments_ = resolvedModes.arguments;
    if (
      arguments_.length === 1 &&
      ["--version", "version"].includes(arguments_[0] ?? "")
    )
      return { stdout: `${VERSION}\n`, stderr: "", exitCode: 0 };
    const modeFor = (parsed?: NonNullable<ReturnType<typeof flags>>) =>
      selectOutputMode({
        json: resolvedModes.json || parsed?.json,
        plain: resolvedModes.plain || parsed?.plain,
        stdoutIsTty,
      });
    let root: Promise<string> | undefined;
    // One port, so workspace.toml is read once however much is asked of it.
    const workspacePort = createWorkspacePort();
    const unguardedRoot = () => (root ??= taskStoreRoot());
    const warnIfUnread = async (at: string) => {
      const unread = await workspacePort.unreadConfiguration?.(at);
      if (unread) state.stderrWarning = unreadWarning(unread);
    };
    // OTSK-600 / DEC-317 Q3 and (a9): a write on a legacy-only data directory,
    // or with both present, refuses (exit 6 drift); a read with both present
    // takes the new directory and prints one stderr line.
    //
    // OTSK-601: the guard runs when a command first asks for its workspace,
    // never before argument validation -- a usage error is decided from argv
    // alone, so it must exit 2 whatever the workspace looks like. Every command
    // reaches its store through resolvedRoot(), so a command that gets past its
    // own validation still cannot touch a legacy or both-present store.
    let guardChecked: Promise<void> | undefined;
    const checkGuard = (): Promise<void> =>
      (guardChecked ??= (async () => {
        // OTSK-741: the project's minimum version comes before every other
        // refusal of a write. It is read from the store the command writes to.
        if (isWriteCommand(arguments_)) {
          await assertMinimumVersion(workspacePort, await unguardedRoot());
          await warnIfUnread(await unguardedRoot());
        }
        if (!(options.legacyWriteGuard ?? LEGACY_WRITE_GUARD_ACTIVE)) return;
        let guardRoot: string | undefined;
        try {
          // Answer from the current directory when it carries a data
          // directory: resolving the Git worktree costs three `git`
          // processes. A command run from a subdirectory finds nothing here
          // and falls back to the worktree root, which is exact.
          if (taskStoreOverride() !== undefined)
            guardRoot = taskStoreOverride();
          else if (await hasDataDirectory(process.cwd()))
            guardRoot = process.cwd();
          else guardRoot = await unguardedRoot();
        } catch {
          // No resolvable workspace: the command's own error names it.
        }
        if (guardRoot === undefined) return;
        const kind = await resolveDataDirectory(guardRoot);
        const refusal = legacyOnlyWriteRefusal(arguments_, kind);
        // OTSK-736: two real folders are compared; one folder under two
        // names keeps the plain texts.
        const two = kind === "both" && !(await sameFolder(guardRoot));
        if (refusal !== null) {
          if (!two) throw new LegacyWriteRefusal(refusal);
          const { message, ...details } = await bothFoldersRefusal(
            guardRoot,
            "this command writes nothing",
          );
          throw new LegacyWriteRefusal(message, details);
        }
        state.stderrNotice = bothPresentReadNotice(arguments_, kind);
        if (two && state.stderrNotice !== null) {
          const { line, key } = await bothFoldersNotice(guardRoot);
          state.stderrNotice = line;
          state.bothFolders = key;
        }
      })());
    // OTSK-764: a write first finishes what a dead command left, so that it
    // reads settled records and picks no id the journal holds.
    let settled: Promise<void> | undefined;
    const resolvedRoot = async () => {
      const resolved = await unguardedRoot();
      await checkGuard();
      if (isWriteCommand(arguments_)) {
        settled ??= resolveActiveDataDirectory(resolved).then((directory) =>
          settleWorkJournal(join(resolved, directory)),
        );
        await settled;
      }
      return resolved;
    };
    // QCLI-495: read once per invocation, like the root above -- a create
    // resolves the common dir once, not once per allocation input.
    let commonDirectory: Promise<string | null> | undefined;
    const resolvedCommonDirectory = () =>
      (commonDirectory ??= workspaceCommonDirectory());
    const git = createGitPort();
    // QCLI-330: read once per invocation. A [tasks] table that cannot be read
    // is CARRIED, never thrown (reviewer finding 2): the write paths refuse
    // with the problem, the manifest reports both fields open, doctor reports
    // the problem, and every read command carries on -- the manifest is
    // lore-cli's probe, so a broken table must not break it. Any other
    // workspace error (not initialized, a bad agents.skill_source) keeps its
    // own behaviour and never leaks into the vocabulary.
    let taskVocabulary: Promise<TaskVocabularyContext> | undefined;
    const configuredTaskVocabulary = () =>
      (taskVocabulary ??= (async () => {
        if (taskStoreOverride() !== undefined)
          // The override names a raw task store and no workspace
          // configuration is read from it (configuredTaskIdPrefix does the
          // same), so the vocabulary is open even when the store happens to
          // sit inside a real workspace.
          return { vocabulary: {} };
        try {
          const configuration = await resolveWorkspaceConfiguration(
            workspacePort,
            process.cwd(),
          );
          return { vocabulary: configuration.taskVocabulary ?? {} };
        } catch (error) {
          if (
            error instanceof WorkspaceError &&
            error.code === "invalid_task_vocabulary"
          )
            return { vocabulary: {}, problem: error.message };
          return { vocabulary: {} };
        }
      })());
    // OTSK-601: a branch that builds its service before it validates its
    // arguments would reach the legacy-write guard first, and a usage error must
    // exit 2 whatever the workspace looks like. Those branches take the service
    // lazily, on the first call that actually needs it.
    const lazily = <T>(make: () => Promise<T>): (() => Promise<T>) => {
      let made: Promise<T> | undefined;
      return () => (made ??= make());
    };
    // OTSK-742: a `partial` sink is passed by the read commands only.
    const taskService = async (partial?: RecordSink) =>
      createTaskService(
        await resolvedRoot(),
        await configuredTaskVocabulary(),
        partial,
      );
    const taskReader = async (partial?: RecordSink) =>
      createTaskReader(await resolvedRoot(), partial);
    const planningService = async (partial?: RecordSink) =>
      createPlanningService(await resolvedRoot(), partial);
    const questionService = async (partial?: RecordSink) =>
      createQuestionService(await resolvedRoot(), partial);
    state.allowedValues = async () => {
      const { statuses, pausedStatus, closedStatus } =
        defaultTaskLifecyclePolicy;
      const { vocabulary }: TaskVocabularyContext =
        await configuredTaskVocabulary();
      return {
        status: [...statuses, pausedStatus, closedStatus].filter(
          (value): value is string => value !== undefined,
        ),
        priority: vocabulary.priorities,
        type: vocabulary.types,
      };
    };
    const reading = async (scope: RecordScope) =>
      (state.records = new RecordReport(scope));
    let taskIdPrefix: Promise<string> | undefined;
    const configuredTaskIdPrefix = () =>
      (taskIdPrefix ??= (async () => {
        if (taskStoreOverride() !== undefined) return "T";
        try {
          const configuration = await resolveWorkspaceConfiguration(
            workspacePort,
            process.cwd(),
          );
          return configuration.taskIdPrefix ?? "T";
        } catch {
          return "T";
        }
      })());
    // OTSK-739: asked before an id is made, so a refusal reserves no number.
    const configuredPrefixProblem = async () =>
      taskIdPrefixProblem(
        workspacePort,
        process.cwd(),
        await configuredTaskIdPrefix(),
        COMMAND_NAME,
      );
    const usableTaskIdPrefix = async () => {
      const problem = await configuredPrefixProblem();
      if (problem !== undefined) throw new RecordValidationError(problem);
      return configuredTaskIdPrefix();
    };
    if (arguments_.length === 0) {
      return output(
        {
          schemaVersion: 1,
          kind: "help.commands",
          data: { commands: withHelp(manifestCommandsFor(legacy)) },
        },
        modeFor(),
        HELP_PRIORITY_KEYS,
      );
    }
    const helpFlagIndex = arguments_.findIndex(
      (argument) => argument === "--help" || argument === "-h",
    );
    const helpWordLeading = arguments_[0] === "help";
    if (helpWordLeading || helpFlagIndex !== -1) {
      const helpArguments = arguments_;
      const topicWords = helpWordLeading
        ? helpArguments.slice(1)
        : helpArguments.slice(0, helpFlagIndex);
      const extraWords = helpWordLeading
        ? []
        : helpArguments.slice(helpFlagIndex + 1);
      if (extraWords.length > 0)
        return failure("usage", "help accepts at most one topic.");
      const helpTarget =
        topicWords.length > 0 ? topicWords.join(" ") : undefined;
      const parsed = flags([]);
      if (!parsed || !only(parsed, []))
        return failure("usage", "help accepts only --json and --plain.");
      const matched = helpTarget
        ? manifestCommandsFor(legacy).filter(
            (entry) =>
              entry.name === helpTarget ||
              entry.name.startsWith(`${helpTarget} `),
          )
        : manifestCommandsFor(legacy);
      if (helpTarget && matched.length === 0)
        return failure("not_found", `No help is available for ${helpTarget}.`);
      const commands = withHelp(matched);
      const details = {
        valueSyntax:
          "Use --flag=<value> to pass a value that begins with --; the value is preserved exactly after the first =.",
        ...(helpTarget === "agents"
          ? {
              usage: `${COMMAND_NAME} agents --check [--require-installed] [--target claude|codex|antigravity] | --update-instructions [--target claude|codex|antigravity] [--force]`,
              check:
                "--check reports missing without failing unless --require-installed is present; strict missing exits 6.",
              drift: "Drift or malformed managed markers exit 6.",
              target:
                "--target selects codex (AGENTS.md, the default), claude (CLAUDE.md), or antigravity (GEMINI.md); each call checks or updates exactly one file. A --check with no --target checks AGENTS.md only, and exits 6 naming the --target to use when AGENTS.md has no Opum Tasks block but CLAUDE.md or GEMINI.md carries one.",
              force:
                'When this workspace\'s agents.skill_source is "plugin" or "none", a leftover skill file at the target\'s own path (.agents/skills/tasks/SKILL.md for codex and antigravity, .claude/skills/tasks/SKILL.md for claude) reports as drift; --force removes it only if its bytes exactly match the generated content, never a hand-edited file. A .claude/skills/tasks/SKILL.md left in a workspace with no Claude target reports as drift under --check --target codex or antigravity and is never removed, --force included; in repo mode only, a workspace with a Quest block in CLAUDE.md still uses it, so it stays green; GEMINI.md alone does not. A skill file the pre-rename release wrote at .claude/skills/quest/SKILL.md or .agents/skills/quest/SKILL.md is reported as a leftover and never removed in any skill-source mode or for any target, --force included: --check reports it and names the path (ODOC-556).',
              plugin:
                'QCLI-371: with the claude or codex target, data.plugin reports the opum-tasks marketplace plugin through that runtime\'s own `plugin list --json`: "installed", "disabled" (installed with enabled:false, never reported as installed), "not-installed", or "not-detectable" (the runtime CLI is absent or unreadable). --check only reports it and prints the remedy. --update-instructions with an explicit --target runs the update for an installed plugin (`claude plugin update opum-tasks@opum --scope <scope>`, or `codex plugin marketplace upgrade opum` then `codex plugin add opum-tasks@opum`, which refreshes every opum plugin for Codex) and never installs or enables one; with no --target it names no runtime, so it only reports and prints the update command. Claude rows for other projects are ignored, and the most specific applicable scope decides enablement. Neither changes the exit code. OPUM_TASKS_AGENT_PLUGINS=off skips detection entirely; the pre-rebrand QUEST_AGENT_PLUGINS name is still honoured until at least 2027-04-01.',
              skillSource: `WHICH skill file follows --target (codex and antigravity: .agents/skills/tasks/SKILL.md; claude: .claude/skills/tasks/SKILL.md), but WHETHER one is generated is governed by agents.skill_source, not --target: "repo" (default) generates it, "plugin" declares it ships from the opum-tasks Claude Code plugin, "none" declares this workspace has no tasks skill file at all. Set it with \`${COMMAND_NAME} init --skill-source <value>\`, or on an existing workspace with \`${COMMAND_NAME} init --reconfigure --skill-source <value>\`.`,
              coverage:
                "Up to two lines in the human and --plain output only, never in --json, and only on a run that reports plugin state; the override line exists only for a disabled, non-managed row. `agents-coverage <state> covers the managed block and the skill file only, not plugin enablement` states what the state verdict is about. `plugin-claude-override <file> (<scope> scope) sets opum-tasks@opum to disabled, and is the effective setting in this checkout` (the committed .claude/settings.json row reads `sets opum-tasks@opum to disabled for every collaborator, and is...`, DEC-238 (a10)) names the settings file that disables the plugin and prints BEFORE the dump that carries the remedy; the remedy is always `--scope local`, and no command that writes a settings file is ever executed (DEC-238 (a6), (a9), QCLI-532).",
            }
          : {}),
      };
      return output(
        {
          schemaVersion: 1,
          kind: "help.commands",
          data: { commands, details },
        },
        modeFor(parsed),
        HELP_PRIORITY_KEYS,
      );
    }
    if (arguments_[0] === "migrate") {
      const parsed = flags(arguments_.slice(1));
      const migrateFlags = ["--dry-run"];
      if (!parsed || !only(parsed, migrateFlags))
        return usageFailure(
          parsed,
          migrateFlags,
          "migrate accepts only --dry-run, --json, and --plain.",
        );
      try {
        // OTSK-661: migrate is the command every legacy refusal now names, so
        // it must reach a `.quest/` directory that has no workspace.toml --
        // the very state it resolves. Its own checks (symlink, both-present,
        // dirty tree) refuse there; resolving through the worktree root keeps
        // it reachable without weakening the not-initialized refusal elsewhere.
        const migrateRoot = async () => {
          const override = taskStoreOverride();
          if (override !== undefined) return override;
          try {
            return (await createWorkspacePort().inspect(process.cwd()))
              .worktreePath;
          } catch (error) {
            assertGitReadable(process.cwd());
            throw error;
          }
        };
        const root = await migrateRoot();
        const report = await migrateDataDirectory(root, {
          dryRun: parsed.values.has("--dry-run"),
          minimumVersion: async () => {
            await warnIfUnread(root);
            return minimumVersionProblem(workspacePort, root);
          },
        });
        // OTSK-723: "already migrated" is not all well if records are not in
        // Git. The last hint ends with the commands, so they stay last.
        const records =
          report.outcome === "already-migrated"
            ? await recordsInGit(root, process.cwd())
            : undefined;
        if (records && records.issues.length > 0)
          return failure(
            "drift",
            `Already migrated, and nothing was written. ${[...new Set(records.issues.map((issue) => issue.hint))].join(" ")}`,
          );
        const kind = "data-directory.migrated";
        const result = records
          ? outputWithRecordsCheck(kind, report, records.check, modeFor(parsed))
          : output({ schemaVersion: 1, kind, data: report }, modeFor(parsed));
        const lines = leftoverSkillLines(report);
        const withLeftovers =
          lines.length === 0 || modeFor(parsed) === "json"
            ? result
            : { ...result, stdout: `${result.stdout}${lines.join("\n")}\n` };
        // DEC-329 rule 1: a dry run on a dirty tree prints the whole plan and
        // still refuses with exit 5, so the refusal survives the preview. The
        // envelope stays the success envelope, because that is the one carrying
        // `outcome: "planned"`; the exit code is what says nothing was written.
        return report.dryRun && report.dirty.length > 0
          ? { ...withLeftovers, exitCode: 5 }
          : withLeftovers;
      } catch (error) {
        if (error instanceof MigrationConflict)
          return failure("conflict", error.message, error.details);
        // Exit 6: the workspace moved and was rewritten and only the index is
        // behind, git ignores the new folder, or git could not be asked. A
        // retry asks again rather than reporting already-migrated.
        if (error instanceof MigrationStagingFailure)
          return failure("drift", error.message);
        throw error;
      }
    }
    if (arguments_[0] === "init") {
      const parsed = flags(arguments_.slice(1));
      const initFlags = [
        "--agent-instructions",
        "--name",
        "--task-id-prefix",
        "--reconfigure",
        "--target",
        "--skill-source",
      ];
      if (!parsed || !only(parsed, initFlags))
        return usageFailure(
          parsed,
          initFlags,
          "init accepts only --name, --task-id-prefix, --agent-instructions, --target, --skill-source, --reconfigure, --json, and --plain.",
        );
      const targetValue = one(parsed, "--target");
      if (
        targetValue !== undefined &&
        targetValue !== "claude" &&
        targetValue !== "codex" &&
        targetValue !== "antigravity"
      )
        return failure(
          "usage",
          `--target must be "claude", "codex", or "antigravity", got "${targetValue}".`,
        );
      if (
        targetValue !== undefined &&
        !parsed.values.has("--agent-instructions")
      )
        return failure("usage", "--target requires --agent-instructions.");
      const target = targetValue as AgentInstructionTarget | undefined;
      const skillSourceValue = one(parsed, "--skill-source");
      if (
        skillSourceValue !== undefined &&
        skillSourceValue !== "repo" &&
        skillSourceValue !== "plugin" &&
        skillSourceValue !== "none"
      )
        return failure(
          "usage",
          `--skill-source must be "repo", "plugin", or "none", got "${skillSourceValue}".`,
        );
      const agentSkillSource = skillSourceValue as AgentSkillSource | undefined;
      // QCLI-330: a bare --reconfigure is no longer a usage error. It is how
      // an existing workspace adopts the default [tasks] vocabulary (added
      // only when neither field is configured; a configured set is left
      // exactly as it is). A never-initialized directory still refuses, as
      // not_initialized, from reconfigureWorkspace itself.
      const reconfigure = parsed.values.has("--reconfigure");
      const explicitFlagsGiven =
        parsed.values.has("--agent-instructions") ||
        parsed.values.has("--name") ||
        parsed.values.has("--task-id-prefix") ||
        parsed.values.has("--skill-source");
      const explicitOutputMode =
        resolvedModes.json ||
        resolvedModes.plain ||
        parsed.json ||
        parsed.plain;
      // --reconfigure updates an existing workspace; the interactive wizard
      // is shaped around a fresh workspace's three questions and does not
      // fit that, so it never applies here regardless of TTY state.
      const gate = initGate({
        reconfigure,
        stdoutIsTty,
        stdinIsTty,
        explicitOutputMode,
        explicitFlagsGiven,
      });
      const interactive = gate.interactive;
      let name = one(parsed, "--name");
      let taskIdPrefix = one(parsed, "--task-id-prefix");
      let writeInstructions = parsed.values.has("--agent-instructions");
      // QCLI-255: set only by the interactive wizard, which can select zero,
      // one, or both instruction files -- undefined here means "the
      // scripted --target/--agent-instructions path", not "none selected".
      let interactiveTargets: readonly AgentInstructionTarget[] | undefined;
      if (interactive) {
        const answers = await runInitWizard(basename(process.cwd()), {
          text: readlinePrompt,
          selectInstructionFiles: clackSelectInstructionFiles,
        });
        // Cancelled: exit cleanly with no partial workspace state. clack's
        // own cancel() already printed the message; initializeWorkspace has
        // not run yet, so nothing was written.
        if (answers === undefined)
          return { stdout: "", stderr: "", exitCode: 0 };
        name = answers.name;
        taskIdPrefix = answers.taskIdPrefix;
        interactiveTargets = answers.targets;
        writeInstructions = answers.targets.length > 0;
      }
      // Fail at init rather than at the first task write, which is where an
      // unusable prefix would otherwise surface.
      if (taskIdPrefix !== undefined && !isValidTaskIdPrefix(taskIdPrefix))
        return failure(
          "usage",
          `Task ID prefix must start with a letter and contain only letters and digits: ${taskIdPrefix}`,
        );
      const workspace = reconfigure
        ? await reconfigureWorkspace(workspacePort, process.cwd(), {
            name,
            taskIdPrefix,
            agentSkillSource,
          })
        : await initializeWorkspace(createWorkspacePort(), process.cwd(), {
            name,
            taskIdPrefix,
            agentSkillSource,
          });
      let instructions: AgentInstructionCheck | undefined;
      let instructionsByTarget:
        | Readonly<Record<string, AgentInstructionCheck>>
        | undefined;
      let skill: AgentInstructionCheck | undefined;
      let skillsByPath:
        | Readonly<Record<string, AgentInstructionCheck>>
        | undefined;
      // QCLI-371 (ADR ruling (a), Amendments 1-2): with a claude or codex
      // target selected, report whether that runtime has the opum-tasks
      // plugin, after target selection and before any instruction or skill
      // write. Detection only: init never installs, enables, or updates.
      let plugins: Partial<Record<AgentRuntime, AgentPluginCheck>> | undefined;
      if (writeInstructions) {
        const runtimes = [
          ...new Set(
            (interactiveTargets ?? [target]).flatMap((selected) => {
              const runtime = runtimeForTarget(selected);
              return runtime ? [runtime] : [];
            }),
          ),
        ];
        if (runtimes.length > 0) {
          const pluginPort = createAgentPluginPort(process.cwd());
          plugins = {};
          for (const runtime of runtimes)
            plugins[runtime] = await detectQuestPlugin(pluginPort, runtime);
        }
      }
      if (writeInstructions) {
        const agentInstructionPort = createAgentInstructionPort(process.cwd());
        ({ instructions, instructionsByTarget, skill, skillsByPath } =
          await writeInitInstructions(
            agentInstructionPort,
            interactiveTargets,
            target,
            agentSkillSource,
          ));
      }
      const initResult = output(
        {
          schemaVersion: 1,
          kind: reconfigure
            ? "workspace.reconfigured"
            : "workspace.initialized",
          data: {
            workspace,
            configuration: { name, taskIdPrefix, agentSkillSource },
            instructions,
            instructionsByTarget,
            skill,
            skillsByPath,
            plugins,
          },
        },
        modeFor(parsed),
      );
      // QCLI-543: a bare init that could not run its wizard says so and names
      // the flags, instead of leaving the user to find no bridge was written.
      return gate.notice
        ? {
            ...initResult,
            stderr: nonInteractiveInitNotice({ stdinIsTty, stdoutIsTty }),
          }
        : initResult;
    }
    if (arguments_[0] === "instructions") {
      // Any leading dash is a flag, not a guide name: `-x` must be a usage
      // error like every other malformed flag, not "unknown guide -x".
      const requested = arguments_[1]?.startsWith("-")
        ? undefined
        : arguments_[1];
      const parsed = flags(arguments_.slice(requested ? 2 : 1));
      if (!parsed || !only(parsed, ["--list"]))
        return usageFailure(
          parsed,
          ["--list"],
          "instructions accepts one guide name, --list, --json, and --plain.",
        );
      if (requested && parsed.values.has("--list"))
        return failure(
          "usage",
          "instructions takes a guide name or --list, not both.",
        );
      if (parsed.values.has("--list"))
        return output(
          {
            schemaVersion: 1,
            kind: "agent.guides",
            data: {
              version: VERSION,
              guides: questGuides.map(({ name, summary }) => ({
                name,
                summary,
              })),
            },
          },
          modeFor(parsed),
        );
      if (requested) {
        const guide = findQuestGuide(requested);
        if (!guide)
          return failure(
            "not_found",
            `Unknown guide ${requested}.`,
            // Deliberately no "all" guide (QCLI-141): guides exist to be
            // loaded one at a time, and --list already covers discovery.
            {
              hint: `Run \`${COMMAND_NAME} instructions --list\` to see the guides. There is no "all" guide; read the one that matches the work.`,
            },
          );
        return output(
          {
            schemaVersion: 1,
            kind: "agent.guide",
            data: {
              version: VERSION,
              name: guide.name,
              summary: guide.summary,
              content: guide.content,
            },
          },
          modeFor(parsed),
        );
      }
      // Bare `instructions` keeps returning the managed block: `agents
      // --check` and every existing caller depend on it byte for byte.
      return output(
        {
          schemaVersion: 1,
          kind: "agent.instructions",
          data: { version: VERSION, content: questAgentInstructions },
        },
        modeFor(parsed),
      );
    }
    if (arguments_[0] === "agents") {
      const parsed = flags(arguments_.slice(1));
      const agentsFlags = [
        "--check",
        "--require-installed",
        "--update-instructions",
        "--target",
        "--force",
      ];
      if (!parsed || !only(parsed, agentsFlags))
        return usageFailure(
          parsed,
          agentsFlags,
          "agents requires --check or --update-instructions.",
        );
      const check = parsed.values.has("--check");
      const requireInstalled = parsed.values.has("--require-installed");
      const update = parsed.values.has("--update-instructions");
      const force = parsed.values.has("--force");
      if (check === update)
        return failure("usage", "agents requires exactly one action.");
      if (requireInstalled && !check)
        return failure("usage", "--require-installed requires --check.");
      const targetValue = one(parsed, "--target");
      if (
        targetValue !== undefined &&
        targetValue !== "claude" &&
        targetValue !== "codex" &&
        targetValue !== "antigravity"
      )
        return failure(
          "usage",
          `--target must be "claude", "codex", or "antigravity", got "${targetValue}".`,
        );
      const target = targetValue as AgentInstructionTarget | undefined;
      const instructionsPath = agentInstructionPathForTarget(target);
      const agentInstructionPort = createAgentInstructionPort(process.cwd());
      const agentSkillSource = await resolveAgentSkillSource(process.cwd());
      const instructionsResult = check
        ? await inspectQuestAgentInstructions(
            agentInstructionPort,
            instructionsPath,
            target,
          )
        : await updateQuestAgentInstructions(
            agentInstructionPort,
            instructionsPath,
            target,
          );
      // QCLI-543/545/548: the skill file follows the target, in every skill-source
      // mode. The OLD Claude path is never this handler's to remove for a
      // codex or antigravity target (opum-doc ODOC-556 R1): it is reported as a leftover below
      // and only ever deleted by its owner, so it is not an orphan candidate.
      const skillPath = questSkillPathForTarget(target);
      const skillResult = check
        ? await inspectQuestSkillFile(
            agentInstructionPort,
            skillPath,
            agentSkillSource,
            target,
          )
        : await updateQuestSkillFile(
            agentInstructionPort,
            skillPath,
            agentSkillSource,
            force,
            target,
          );
      // A skill file left behind in a workspace is reported, never deleted
      // (opum-doc ruling, ODOC-556). The current Claude path is a leftover for
      // a codex or antigravity target unless a claude target is in use; a file
      // the pre-rename release wrote at an old `skills/quest` path is a
      // leftover whatever the target -- including claude.
      let leftoverResult: ReturnType<typeof checkLeftoverQuestSkill>;
      if (check) {
        const claudePathInUse =
          (
            await inspectQuestAgentInstructions(
              agentInstructionPort,
              agentInstructionPathForTarget("claude"),
              "claude",
            )
          ).state !== "missing";
        leftoverResult = checkLeftoverQuestSkill(
          target ?? "codex",
          await agentInstructionPort.read(questSkillPath),
          await agentInstructionPort.read(legacyClaudeQuestSkillPath),
          await agentInstructionPort.read(legacyCodexQuestSkillPath),
          claudePathInUse,
          generatesQuestSkillFile(agentSkillSource),
        );
      }
      if (check) {
        // QCLI-373: a bare --check reads AGENTS.md. When that file has no Quest
        // block but another target's file does, exiting 0 would report on the
        // wrong file; refuse and name the --target instead of guessing one.
        if (
          targetValue === undefined &&
          instructionsResult.state === "missing"
        ) {
          const carrying: AgentInstructionTarget[] = [];
          for (const other of ["claude", "antigravity"] as const) {
            const otherResult = await inspectQuestAgentInstructions(
              agentInstructionPort,
              agentInstructionPathForTarget(other),
              other,
            );
            if (otherResult.state !== "missing") carrying.push(other);
          }
          if (carrying.length > 0)
            return failure(
              "validation",
              `No --target was given, so this checked ${agentInstructionPathForTarget("codex")} (the codex default), which has no Quest block; ${carrying.map((other) => `${agentInstructionPathForTarget(other)} carries one`).join(" and ")}. Re-run with ${carrying.map((other) => `--target ${other}`).join(" or ")}.`,
            );
        }
        if (instructionsResult.state === "drift")
          return failure("drift", instructionsResult.message);
        if (skillResult.state === "drift" || skillResult.state === "orphaned")
          return failure("drift", skillResult.message);
        if (leftoverResult !== undefined)
          return failure("drift", leftoverResult.message);
        if (
          requireInstalled &&
          (instructionsResult.state === "missing" ||
            skillResult.state === "missing")
        )
          return failure(
            "validation",
            `Quest agent instruction block is missing. Run ${COMMAND_NAME} agents --update-instructions${target ? ` --target ${target}` : ""}.`,
          );
      }
      // QCLI-371: --check only detects and reports (ruling 19); the manual
      // update runs the plugin update for an installed plugin, and never
      // installs or enables one (ruling 21). Antigravity has no plugin.
      const runtime = runtimeForTarget(target);
      const plugin =
        runtime === undefined
          ? undefined
          : check
            ? await detectQuestPlugin(
                createAgentPluginPort(process.cwd()),
                runtime,
              )
            : await updateQuestPlugin(
                createAgentPluginPort(process.cwd()),
                runtime,
                targetValue !== undefined,
              );
      // DEC-238 (a6), QCLI-532: `state` answers for the managed instructions
      // block alone. The human and --plain views say so in the shared
      // `agents-coverage` sentence rather than a JSON field, and the override
      // sentence uses the same bytes lore-cli emits for opum-lore with only
      // the plugin id swapped. `--json` carries the structure instead:
      // `plugin.override` names the settings file and its scope.
      const data = { ...instructionsResult, skill: skillResult, plugin };
      const lines = renderAgentCheckLines(data);
      return output(
        {
          schemaVersion: 1,
          kind: "agent.instructions-status",
          data,
        },
        modeFor(parsed),
        [],
        {},
        () => `${lines.before}${renderHumanPayload(data)}${lines.after}`,
      );
    }
    if (arguments_[0] === "completion" && arguments_[1] === "bash") {
      const parsed = flags(arguments_.slice(2));
      if (!parsed || !only(parsed, []))
        return usageFailure(
          parsed,
          [],
          "completion bash accepts only --json and --plain.",
        );
      return output(
        {
          schemaVersion: 1,
          kind: "completion.script",
          data: {
            shell: "bash",
            script: `complete -W '${[...new Set(manifestCommandsFor(legacy).flatMap((entry) => entry.name.split(" ")))].join(" ")}' ${COMMAND_NAME}`,
          },
        },
        modeFor(parsed),
      );
    }
    if (arguments_[0] === "sqlite-smoke") {
      const parsed = flags(arguments_.slice(1));
      if (!parsed || !only(parsed, []))
        return usageFailure(
          parsed,
          [],
          "sqlite-smoke accepts only --json and --plain.",
        );
      const database = new Database(":memory:");
      try {
        const row = database.query("SELECT 1 AS value").get() as {
          readonly value: number;
        };
        return output(
          {
            schemaVersion: 1,
            kind: "sqlite.smoke",
            data: { value: row.value },
          },
          modeFor(parsed),
        );
      } finally {
        database.close();
      }
    }
    if (arguments_[0] === "migration-smoke") {
      const parsed = flags(arguments_.slice(1));
      if (!parsed || !only(parsed, []))
        return usageFailure(
          parsed,
          [],
          "migration-smoke accepts only --json and --plain.",
        );
      return output(await migrationSmokeResult(), modeFor(parsed));
    }
    if (arguments_[0] === "migration" && arguments_[1] === "backlog") {
      const action = arguments_[2];
      const parsed = flags(arguments_.slice(3));
      if (!action || !parsed)
        return failure("usage", "migration backlog requires a valid action.");
      const source = one(parsed, "--source");
      const digest = one(parsed, "--digest");
      const backlogDirectory = one(parsed, "--backlog-dir");
      const preserveSourceIds = parsed.values.has("--preserve-source-ids");
      const sourceFamily = one(parsed, "--source-family");
      const root = await resolvedRoot();
      if (preserveSourceIds !== Boolean(sourceFamily))
        return failure(
          "usage",
          "--preserve-source-ids and --source-family must be given together.",
        );
      if (sourceFamily !== undefined && !isValidTaskIdPrefix(sourceFamily))
        return failure(
          "usage",
          `--source-family must start with a letter and contain only letters and digits: ${sourceFamily}`,
        );
      const preservation = preserveSourceIds
        ? { family: sourceFamily as string }
        : undefined;
      const migrationBacklogFallback =
        "migration backlog requires preview --source, apply --source --digest, status --digest, or rollback --digest.";
      /**
       * QCLI-520: the migration's view of the shared allocator. Every source
       * `quest task create` already reads is wired here too, through the same
       * helpers -- the refs scan is MAJOR 2's fix, because a record committed
       * on a branch no worktree has checked out is invisible to the worktree
       * scan and would otherwise be minted onto.
       *
       * `commonDirectory` resolves null for an `OPUM_TASKS_TASK_STORE`
       * caller, which the allocator degrades correctly (no lock, ledger or
       * worktree scan);
       * that is the allocation the no-Git-repository caller supplies, not an
       * absent allocator.
       */
      const backlogAllocation = (
        onStaleLock?: (block: {
          readonly brokeStaleLock: boolean;
          readonly lockPath: string | null;
        }) => void,
      ): BacklogIdAllocation => ({
        git,
        worktreeRoot: root,
        commonDirectory: resolvedCommonDirectory,
        idsOnOtherRefs: async (marker, recordDirectories) =>
          recordDirectories === null
            ? await planningIdsOnOtherRefs(git, root, marker)
            : await idsOnOtherRefs(git, root, marker, recordDirectories),
        // QCLI-526 (QCLI-520 round-2 N2): the release carries the entries the
        // reservation wrote, so it cannot withdraw another run's entry that
        // happens to carry the same id and family.
        releaseIds: async (family, marker, reservations) =>
          releaseIdBlock(
            {
              git,
              worktreeRoot: root,
              commonDirectory: await resolvedCommonDirectory(),
              marker,
              family,
            },
            reservations,
          ),
        ...(onStaleLock === undefined ? {} : { recordStaleLock: onStaleLock }),
      });
      if (action === "preview" && source) {
        const previewFlags = [
          "--source",
          "--backlog-dir",
          "--preserve-source-ids",
          "--source-family",
        ];
        if (!only(parsed, previewFlags))
          return usageFailure(parsed, previewFlags, migrationBacklogFallback);
        return output(
          {
            schemaVersion: 1,
            kind: "migration.backlog-preview",
            data: await (
              await createBacklogImportService(
                root,
                source,
                backlogDirectory,
                await configuredTaskIdPrefix(),
                backlogAllocation(),
                await configuredPrefixProblem(),
              )
            ).preview(preservation),
          },
          modeFor(parsed),
        );
      }
      if (action === "apply" && source && digest) {
        const applyFlags = [
          "--source",
          "--digest",
          "--backlog-dir",
          "--preserve-source-ids",
          "--source-family",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, applyFlags))
          return usageFailure(parsed, applyFlags, migrationBacklogFallback);
        if (!actor(parsed))
          return failure(
            "denied",
            "Backlog migration writes require an explicit actor declaration.",
          );
        // QCLI-520 round 1 (MINOR 1): a reservation that broke a stale lock
        // reports it on stderr with the same `Warning:` shape a create emits.
        const allocationNotice: {
          brokeStaleLock: boolean;
          lockPath: string | null;
        } = { brokeStaleLock: false, lockPath: null };
        const applied = await (
          await createBacklogImportService(
            root,
            source,
            backlogDirectory,
            await configuredTaskIdPrefix(),
            backlogAllocation((block) => {
              if (!block.brokeStaleLock) return;
              allocationNotice.brokeStaleLock = true;
              allocationNotice.lockPath = block.lockPath;
            }),
            await configuredPrefixProblem(),
          )
        ).apply(digest, preservation);
        return withAllocationNotice(
          output(
            {
              schemaVersion: 1,
              kind: "migration.backlog-applied",
              data: applied,
            },
            modeFor(parsed),
          ),
          allocationNotice,
        );
      }
      if (action === "status" && digest) {
        if (!only(parsed, ["--digest"]))
          return usageFailure(parsed, ["--digest"], migrationBacklogFallback);
        return output(
          {
            schemaVersion: 1,
            kind: "migration.backlog-status",
            data: await (await createBacklogImportService(root, "")).status(
              digest,
            ),
          },
          modeFor(parsed),
        );
      }
      if (action === "rollback" && digest) {
        const rollbackFlags = [
          "--digest",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, rollbackFlags))
          return usageFailure(parsed, rollbackFlags, migrationBacklogFallback);
        if (!actor(parsed))
          return failure(
            "denied",
            "Backlog migration writes require an explicit actor declaration.",
          );
        return output(
          {
            schemaVersion: 1,
            kind: "migration.backlog-rolled-back",
            data: await (await createBacklogImportService(root, "")).rollback(
              digest,
            ),
          },
          modeFor(parsed),
        );
      }
      return failure("usage", migrationBacklogFallback);
    }
    if (arguments_[0] === "manifest") {
      const parsed = flags(arguments_.slice(1));
      if (!parsed || !only(parsed, []))
        return usageFailure(
          parsed,
          [],
          "manifest accepts only --json and --plain.",
        );
      return output(
        manifestResult(await configuredTaskVocabulary(), legacy),
        modeFor(parsed),
      );
    }
    if (arguments_[0] === "board" && arguments_[1] === "export") {
      const target = arguments_[2];
      const parsed = flags(arguments_.slice(target ? 3 : 2));
      if (!target || !parsed || !only(parsed, ["--force"]))
        return usageFailure(
          parsed,
          ["--force"],
          "board export requires a target file and accepts only --force, --json, and --plain.",
        );
      // This writes outside .quest/, so it never clobbers silently.
      const alreadyThere = await stat(target).then(
        () => true,
        () => false,
      );
      if (!parsed.values.has("--force") && alreadyThere)
        return failure("conflict", `${target} already exists.`, {
          hint: "Pass --force to overwrite it.",
        });
      const report = await reading({
        kind: "list",
        reads: inFolders(...TASK_FOLDERS, "planning.json"),
      });
      const planning = await planningService(report);
      const tasks = await taskService();
      const board = await planning.boardMarkdown(
        await taskReader(report),
        tasks.lifecycle.statuses,
      );
      const content = `${incompleteBoardNote(report)}${board}`;
      try {
        await writeFile(target, content, "utf8");
      } catch (error) {
        return failure(
          "validation",
          `Quest could not write ${target}: ${
            error instanceof Error ? error.message : "unknown error"
          }`,
          { hint: "Check that the parent directory exists and is writable." },
        );
      }
      return output(
        {
          schemaVersion: 1,
          kind: "project.board-export",
          data: { path: target, bytes: Buffer.byteLength(content, "utf8") },
        },
        modeFor(parsed),
      );
    }
    // OTSK-765: its own read; plain `overview` stays as it is.
    if (arguments_[0] === "overview" && arguments_.includes("--worktrees")) {
      const parsed = flags(arguments_.slice(1));
      const allowed = ["--worktrees", "--base"];
      if (!parsed || !only(parsed, allowed))
        return usageFailure(
          parsed,
          allowed,
          "overview --worktrees takes --base <ref> (plus --json and --plain).",
        );
      const base = one(parsed, "--base");
      try {
        const data = await overviewWorktrees({
          git: createGitPort(),
          root: await resolvedRoot(),
          ...(base === undefined ? {} : { base }),
        });
        const result = output(
          { schemaVersion: 1, kind: "project.overview-worktrees", data },
          modeFor(parsed),
        );
        const notes = data.coverage.unread.map((item) =>
          cleanAddresses(
            `not read: ${item.worktree ?? base ?? "main"}${item.file ? `/${item.file}` : ""}: ${item.reason}\n`,
          ),
        );
        if (
          data.coverage.history === "no-main" &&
          [...data.tasks, ...data.questions, ...data.drafts].some(
            (item) => item.differs,
          )
        )
          notes.unshift(
            "no main branch was found, so no copy counts as older; use --base <ref> to name one\n",
          );
        return { ...result, stderr: `${result.stderr}${notes.join("")}` };
      } catch (error) {
        if (error instanceof BaseNotFoundError)
          return failure("not_found", error.message, {
            input: { base: error.base },
          });
        throw error;
      }
    }
    if (["overview", "board", "doctor"].includes(arguments_[0] ?? "")) {
      const parsed = flags(arguments_.slice(1));
      if (!parsed || !only(parsed, []))
        return usageFailure(
          parsed,
          [],
          `${arguments_[0]} accepts only --json and --plain.`,
        );
      // OTSK-742: `doctor` reads every store, the questions too.
      const met = await reading(
        arguments_[0] === "doctor"
          ? { kind: "doctor", reads: () => true }
          : {
              kind: "list",
              reads: inFolders(...TASK_FOLDERS, "planning.json"),
            },
      );
      const planning = await planningService(met);
      if (arguments_[0] === "doctor") {
        const report = await planning.doctor(
          await taskReader(met),
          (await taskService()).lifecycle,
          (await taskService()).vocabulary,
          (await taskService()).vocabularyProblem,
          () =>
            met
              .broken()
              .filter(inFolders(...TASK_FOLDERS))
              .flatMap((problem) => problem.id ?? []),
          (id) => met.files.get(id) ?? `${id}.json`,
          async () => ({
            unlisted: met.unlisted.some((folder) => !/drafts$/u.test(folder)),
            questions: await (await questionService(met)).list(),
          }),
        );
        const records = await recordsInGit(await resolvedRoot(), process.cwd());
        // OTSK-740: an override names a raw store, so no configuration is read.
        const newer = newerDoctorIssues(
          met.newer(),
          taskStoreOverride() === undefined
            ? ((await workspacePort.newerMarks?.(await resolvedRoot())) ?? [])
            : [],
        );
        // OTSK-741: an override store's [format] counts.
        const minimum = minimumVersionDoctorIssues(
          await minimumVersionProblem(workspacePort, await resolvedRoot()),
        );
        const workDirectory = join(
          await resolvedRoot(),
          await resolveActiveDataDirectory(await resolvedRoot()),
        );
        // OTSK-764: the tasks are read first and the questions last, so an
        // ask that runs wholly in between cannot read as a question missing.
        const tasks = (await (await taskReader(met)).readAll()).tasks;
        const unfinished = await unfinishedQuestion(workDirectory);
        const storedQuestions = await (await questionService(met)).list();
        const issues = [
          ...report.issues,
          ...(unfinished === null
            ? []
            : [
                {
                  code: "work_unfinished",
                  file: shownRecordPath(join(workDirectory, WORK_JOURNAL)),
                  ...(unfinished ? { question: unfinished } : {}),
                  problem: unfinished
                    ? `the command that asked ${unfinished} was cut off, or still runs`
                    : "isn't a journal this version can finish, so every write is refused",
                  hint: unfinished
                    ? "The next command that writes finishes it. Don't ask it again."
                    : "Update Opum Tasks if a newer version wrote it; otherwise move the file away.",
                },
              ]),
          ...(met
            .broken()
            .some(
              (problem) =>
                problem.id === null && /questions$/u.test(problem.file),
            )
            ? []
            : questionMissingDoctorIssues(
                tasks,
                // A broken question file is its own issue, not a missing one.
                new Set([
                  ...storedQuestions.map((question) => question.id as string),
                  ...(unfinished ? [unfinished] : []),
                  ...met.broken().flatMap((problem) => problem.id ?? []),
                ]),
                (id) => met.files.get(id) ?? `${id}.json`,
              )),
          ...records.issues,
          ...duplicateDoctorIssues(met.duplicates),
          ...(taskStoreOverride() === undefined
            ? settingDoctorIssues(
                await workspacePort.writtenSettings?.(await resolvedRoot()),
              )
            : []),
          ...unreadableDoctorIssues(
            met.broken(),
            met.broken().length > 0 ? await state.allowedValues!() : {},
          ),
          ...newer,
          ...minimum,
          ...unreadDoctorIssues(
            await workspacePort.unreadConfiguration?.(await resolvedRoot()),
          ),
        ];
        return outputWithRecordsCheck(
          "project.doctor",
          { healthy: issues.length === 0, issues },
          records.check,
          modeFor(parsed),
        );
      }
      const data =
        arguments_[0] === "overview"
          ? await planning.overview(await taskReader(met))
          : await planning.board(await taskReader(met));
      const kind =
        arguments_[0] === "overview" ? "project.overview" : "project.board";
      return output({ schemaVersion: 1, kind, data }, modeFor(parsed));
    }
    if (arguments_[0] === "check") {
      const parsed = flags(arguments_.slice(1));
      const checkFlags = ["--continuity", "--base"];
      if (!parsed || !only(parsed, checkFlags))
        return usageFailure(
          parsed,
          checkFlags,
          "check accepts --continuity --base <ref> (plus --json and --plain).",
        );
      // QCLI-415/DEC-18: --continuity is required rather than implied even
      // though it is the only check today. The fleet wires
      // `quest check --continuity --base <ref>` into each repository's CI
      // (DEC-18's adoption step), so a bare `quest check` silently meaning
      // "continuity" would make a second check's arrival a breaking change in
      // the one place the fleet copies a line from.
      if (!parsed.values.has("--continuity"))
        return failure(
          "usage",
          "check requires --continuity --base <ref>; continuity is the only check today.",
        );
      const baseRef = one(parsed, "--base");
      if (baseRef === undefined)
        return failure("usage", "check --continuity requires --base <ref>.");
      const result = await createContinuityCheckService(
        await resolvedRoot(),
        await taskService(),
      ).check(baseRef);
      if (!result.ok) {
        const problem = result.failure;
        if (problem.reason === "base_unresolvable")
          return failure(
            "not_found",
            `check --continuity --base ${JSON.stringify(baseRef)} names no revision this clone can resolve (${problem.detail}). Nothing was checked.`,
            {
              input: { baseRef },
              hint: "Pass a ref this clone already has: a branch, a tag, or a commit sha. The check reads local objects only and never fetches.",
            },
          );
        if (problem.reason === "no_merge_base")
          return failure(
            "validation",
            `The merge base of ${JSON.stringify(baseRef)} and HEAD could not be computed (${problem.detail}). Nothing was checked.`,
            {
              input: { baseRef },
              hint: "The check compares against the merge base, so a branch behind its base is not charged for ids it never had; histories with nothing in common have no merge base.",
            },
          );
        if (problem.reason === "empty_base")
          // The positive control (QCLI-415 AC1): a read of zero records
          // passes no check that could not also pass a misdirected --base.
          return failure(
            "validation",
            `check --continuity read 0 task records at ${problem.base}, the merge base of ${JSON.stringify(baseRef)} and HEAD. An empty read is a failure, not a pass.`,
            {
              input: { baseRef, base: problem.base },
              hint: "An empty base usually means it names a revision from before the tracker existed, a different repository, or a layout this check does not know. Nothing was verified, so this cannot report clean.",
            },
          );
        const unread = problem.paths.slice(0, 10);
        const unreadRemainder = problem.paths.length - unread.length;
        return failure(
          "validation",
          `check --continuity could not read ${problem.paths.length} task record(s) at ${problem.base}: ${unread.join(", ")}${unreadRemainder > 0 ? `, and ${unreadRemainder} more` : ""}. Nothing was checked.`,
          {
            input: { baseRef, base: problem.base, paths: problem.paths },
            hint: "A record the check cannot read is a record whose disappearance it could not report, so the check fails rather than narrowing its own population.",
          },
        );
      }
      const report = result.report;
      if (report.missing.length > 0) {
        const shown = report.missing.slice(0, 20);
        const remainder = report.missing.length - shown.length;
        return failure(
          "drift",
          `Record continuity: ${report.missing.length} of ${report.references} references present at the merge base of ${JSON.stringify(baseRef)} (${report.base.slice(0, 12)}) resolve to no task record: ${shown.join(", ")}${remainder > 0 ? `, and ${remainder} more` : ""}.`,
          {
            input: {
              baseRef,
              base: report.base,
              records: report.records,
              references: report.references,
              resolved: report.resolved,
              missing: report.missing,
            },
            hint: "A task record may live in .opum/tasks/tasks, .opum/tasks/completed or .opum/tasks/archive/tasks and resolves by id or alias. If a commit moved a record, it must land both halves of the move -- `git add -A .opum/tasks/`.",
          },
        );
      }
      return output(
        { schemaVersion: 1, kind: "check.continuity", data: report },
        modeFor(parsed),
      );
    }
    if (arguments_[0] === "cleanup") {
      const parsed = flags(arguments_.slice(1));
      const cleanupFlags = [
        "--dry-run",
        "--confirm",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed || !only(parsed, cleanupFlags))
        return usageFailure(
          parsed,
          cleanupFlags,
          "cleanup accepts --dry-run or --confirm with an actor.",
        );
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Cleanup requires an explicit actor declaration.",
        );
      const confirmed = parsed.values.has("--confirm");
      const data = await (await planningService()).cleanup(
        { dryRun: parsed.values.has("--dry-run") || !confirmed, confirmed },
        crypto.randomUUID(),
      );
      return output(
        { schemaVersion: 1, kind: "project.cleanup", data },
        modeFor(parsed),
      );
    }
    if (legacy && arguments_[0] === "browser") {
      const parsed = flags(arguments_.slice(1));
      if (!parsed || !only(parsed, ["--port"]))
        return usageFailure(
          parsed,
          ["--port"],
          "browser accepts --port, --json, and --plain.",
        );
      const requestedPort = one(parsed, "--port");
      const port = requestedPort === undefined ? 0 : Number(requestedPort);
      if (!Number.isInteger(port) || port < 0 || port > 65535)
        return failure(
          "usage",
          "browser --port must be an integer from 0 through 65535.",
        );
      const workspaceRoot = await resolvedRoot();
      const started = await startBrowserServer(
        {
          tasks: await taskReader(),
          planning: await planningService(),
        },
        {
          port,
          // QCLI-348: only a definite "not there" stops the server. Any other
          // stat failure (permissions, a transient I/O error) keeps it up.
          workspace: {
            exists: () =>
              stat(workspaceRoot).then(
                () => true,
                (error: NodeJS.ErrnoException) =>
                  error.code !== "ENOENT" && error.code !== "ENOTDIR",
              ),
          },
        },
      );
      // OTSK-747: the open server keeps the process running, so close it when
      // nobody reads the address any more.
      process.stdout.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") throw error;
        void started.close();
      });
      return output(
        {
          schemaVersion: 1,
          kind: "browser.started",
          data: {
            host: started.host,
            port: started.port,
            overview: `http://${started.host}:${started.port}/overview`,
            board: `http://${started.host}:${started.port}/board`,
          },
        },
        modeFor(parsed),
      );
    }
    if (arguments_[0] === "milestone" || arguments_[0] === "decision") {
      const group = arguments_[0];
      const action = arguments_[1];
      const rest = arguments_.slice(2);
      if (
        ["create", "view", "edit", "delete"].includes(action ?? "") ||
        (group === "milestone" && action === "archive")
      ) {
        const refused = flagShapedPositional(
          `${group} ${action}`,
          rest[0],
          action === "create" ? "title" : `${group} id`,
        );
        if (refused) return refused;
      }
      const isMilestone = group === "milestone";
      // QCLI-447: `--adr` and `--supersedes` take one id each, on both
      // decision write commands, so the parser must treat a repeat as arity-
      // correct rather than as a duplicate.
      const decisionRepeatable = ["--adr", "--supersedes"];
      const parsed = flags(
        rest.slice(
          action === "create" ||
            action === "view" ||
            action === "edit" ||
            action === "delete" ||
            action === "archive"
            ? 1
            : 0,
        ),
        action === "create"
          ? ["--task", ...(isMilestone ? [] : decisionRepeatable)]
          : action === "edit"
            ? isMilestone
              ? ["--add-task", "--remove-task", "--replace-task"]
              : decisionRepeatable
            : [],
      );
      if (!action || !parsed)
        return failure("usage", `${group} requires a valid action.`);
      const planning = lazily(planningService);
      const planningFallback = `${group} action is invalid or missing required arguments.`;
      const listFlags = isMilestone ? ["--include-archived"] : [];
      if (action === "list") {
        if (!only(parsed, listFlags))
          return usageFailure(parsed, listFlags, planningFallback);
        const kind = isMilestone ? "milestone" : "decision";
        const stored = await planningService(
          await reading({
            kind: "list",
            reads: planningEntries(isMilestone ? "milestones" : "decisions"),
          }),
        );
        const data = (
          isMilestone
            ? await stored.listMilestones(
                parsed.values.has("--include-archived"),
              )
            : await stored.listDecisions()
        ).map((record) => cleanRecordForDisplay(record, kind));
        return output(
          {
            schemaVersion: 1,
            kind: isMilestone ? "milestone.list" : "decision.list",
            data,
          },
          modeFor(parsed),
        );
      }
      if (action === "view" && rest[0]) {
        if (!only(parsed, []))
          return usageFailure(parsed, [], planningFallback);
        const kind = isMilestone ? "milestone" : "decision";
        const stored = await planningService(
          await reading({
            kind: "view",
            reads: planningEntries(isMilestone ? "milestones" : "decisions"),
            wanted: rest[0],
          }),
        );
        const data = cleanRecordForDisplay(
          isMilestone
            ? await stored.viewMilestone(rest[0])
            : await stored.viewDecision(rest[0]),
          kind,
        );
        return output(
          {
            schemaVersion: 1,
            kind: isMilestone ? "milestone.view" : "decision.view",
            data,
          },
          modeFor(parsed),
        );
      }
      if (action === "create" && rest[0]) {
        const createFlags = [
          "--id",
          "--status",
          "--description",
          "--context",
          "--outcome",
          "--task",
          // QCLI-447: the widened decision record's inputs. Kept off the
          // milestone branch so `milestone create --scope ...` is still an
          // unrecognized flag rather than a silently discarded one.
          ...(isMilestone
            ? []
            : [
                "--source",
                "--decided-by",
                "--decided-at",
                "--scope",
                "--adr",
                "--supersedes",
              ]),
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, createFlags))
          return usageFailure(parsed, createFlags, planningFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            `${group} writes require an explicit actor declaration.`,
          );
        // OTSK-762: refused before an id is reserved.
        const now = new Date();
        const decided = decidedAtInput(one(parsed, "--decided-at"), now);
        if ("refusal" in decided) return decided.refusal;
        const createStatus = one(parsed, "--status");
        // The date rules read the status only; the id comes later.
        const dated = isMilestone
          ? undefined
          : withDecidedAt(
              undefined,
              {
                id: "DEC-0" as `DEC-${number}`,
                title: rest[0],
                outcome: "Undecided",
                status: (createStatus ?? "proposed") as DecisionStatus,
              },
              decided.at,
              now,
            );
        if (!isMilestone && !dated) return decidedAtStatusRefusal();
        // OTSK-740: before an id is reserved.
        await (await planning()).assertFileNotNewer();
        const allocation = await idForCreate(one(parsed, "--id"), async () =>
          nextPlanningId(
            await planning(),
            isMilestone ? "M" : "DEC",
            git,
            await resolvedRoot(),
            await resolvedCommonDirectory(),
          ),
        );
        const id = allocation.id;
        // Each `one()` call runs once: it throws on a repeated flag, so a
        // second read would be a second arity check rather than a lookup.
        // Absent inputs stay absent from the record (`{}` spread), so a
        // decision created without them carries the old key set exactly.
        const source = one(parsed, "--source");
        const decidedBy = one(parsed, "--decided-by") as
          | DecisionDecidedBy
          | undefined;
        const scope = one(parsed, "--scope") as DecisionScope | undefined;
        const adrs = parsed.values.get("--adr");
        const supersedes = parsed.values.get("--supersedes");
        const result = isMilestone
          ? await (await planning()).createMilestone(
              {
                id: id as `M-${number}`,
                title: rest[0],
                description: one(parsed, "--description"),
                status: (createStatus ?? "open") as "open" | "closed",
                taskIds: parsed.values.get("--task") ?? [],
              },
              crypto.randomUUID(),
            )
          : await (await planning()).createDecision(
              {
                id: id as `DEC-${number}`,
                title: rest[0],
                context: one(parsed, "--context"),
                outcome: one(parsed, "--outcome") ?? "Undecided",
                status: (createStatus ?? "proposed") as DecisionStatus,
                ...(dated?.decidedAt === undefined
                  ? {}
                  : { decidedAt: dated.decidedAt }),
                ...(source === undefined ? {} : { source }),
                ...(decidedBy === undefined ? {} : { decidedBy }),
                ...(scope === undefined ? {} : { scope }),
                ...(adrs === undefined ? {} : { adrs }),
                ...(supersedes === undefined ? {} : { supersedes }),
              },
              crypto.randomUUID(),
            );
        return withAllocationNotice(
          output(
            {
              schemaVersion: 1,
              kind: isMilestone ? "milestone.created" : "decision.created",
              // QCLI-265: the record itself, not {record, result}. `result` is
              // the same mutation wrapper QCLI-264 unwrapped elsewhere.
              data: cleanRecordForDisplay(
                result.record,
                isMilestone ? "milestone" : "decision",
              ),
            },
            modeFor(parsed),
          ),
          allocation,
        );
      }
      if (action === "delete" && rest[0]) {
        const deleteFlags = ["--actor", "--actor-kind", "--accountable-human"];
        if (!only(parsed, deleteFlags))
          return usageFailure(parsed, deleteFlags, planningFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            `${group} writes require an explicit actor declaration.`,
          );
        const data = isMilestone
          ? await (await planning()).deleteMilestone(
              rest[0],
              crypto.randomUUID(),
            )
          : await (await planning()).deleteDecision(
              rest[0],
              crypto.randomUUID(),
            );
        return output(
          {
            schemaVersion: 1,
            kind: isMilestone ? "milestone.deleted" : "decision.deleted",
            data: cleanRecordForDisplay(
              data.record,
              isMilestone ? "milestone" : "decision",
            ),
          },
          modeFor(parsed),
        );
      }
      if (action === "edit" && rest[0]) {
        const editFlags = [
          "--title",
          "--status",
          "--description",
          "--context",
          "--outcome",
          ...(isMilestone
            ? ["--add-task", "--remove-task", "--replace-task"]
            : [
                "--source",
                "--decided-by",
                "--decided-at",
                "--scope",
                "--adr",
                "--supersedes",
              ]),
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, editFlags))
          return usageFailure(parsed, editFlags, planningFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            `${group} writes require an explicit actor declaration.`,
          );
        // Read each input once: `one()` refuses a repeat, so a second read
        // would be a second arity check rather than a lookup. An absent input
        // is spread away, so an edit that names none of the widened fields
        // leaves an existing record's key set exactly as it was.
        const title = one(parsed, "--title");
        const description = one(parsed, "--description");
        const context = one(parsed, "--context");
        const outcome = one(parsed, "--outcome");
        const status = one(parsed, "--status");
        const source = one(parsed, "--source");
        const decidedBy = one(parsed, "--decided-by") as
          | DecisionDecidedBy
          | undefined;
        const scope = one(parsed, "--scope") as DecisionScope | undefined;
        const adrs = parsed.values.get("--adr");
        const supersedes = parsed.values.get("--supersedes");
        const now = new Date();
        const decided = decidedAtInput(one(parsed, "--decided-at"), now);
        if ("refusal" in decided) return decided.refusal;
        const existingDecision = isMilestone
          ? undefined
          : await (await planning()).viewDecision(rest[0]);
        const editedDecision =
          existingDecision &&
          withDecidedAt(
            existingDecision,
            {
              ...existingDecision,
              ...(title ? { title } : {}),
              ...(context !== undefined ? { context } : {}),
              ...(outcome ? { outcome } : {}),
              ...(status ? { status: status as DecisionStatus } : {}),
              ...(source === undefined ? {} : { source }),
              ...(decidedBy === undefined ? {} : { decidedBy }),
              ...(scope === undefined ? {} : { scope }),
              ...(adrs === undefined ? {} : { adrs }),
              ...(supersedes === undefined ? {} : { supersedes }),
            },
            decided.at,
            now,
          );
        if (existingDecision && !editedDecision)
          return decidedAtStatusRefusal();
        const existingMilestone = isMilestone
          ? await (await planning()).viewMilestone(rest[0])
          : undefined;
        const data = existingMilestone
          ? await (await planning()).updateMilestone(
              {
                ...existingMilestone,
                ...(title ? { title } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(status
                  ? {
                      status: status as "open" | "closed",
                    }
                  : {}),
                taskIds: updatedMilestoneTaskIds(
                  existingMilestone.taskIds,
                  parsed,
                  existingMilestone.id,
                ),
              },
              crypto.randomUUID(),
              existingMilestone,
            )
          : await (await planning()).updateDecision(
              editedDecision as Decision,
              crypto.randomUUID(),
              existingDecision as Decision,
            );
        return output(
          {
            schemaVersion: 1,
            kind: isMilestone ? "milestone.updated" : "decision.updated",
            data: cleanRecordForDisplay(
              data.record,
              isMilestone ? "milestone" : "decision",
            ),
          },
          modeFor(parsed),
        );
      }
      if (action === "archive" && isMilestone && rest[0]) {
        const archiveFlags = ["--actor", "--actor-kind", "--accountable-human"];
        if (!only(parsed, archiveFlags))
          return usageFailure(parsed, archiveFlags, planningFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            `${group} writes require an explicit actor declaration.`,
          );
        return output(
          {
            schemaVersion: 1,
            kind: "milestone.archived",
            data: cleanRecordForDisplay(
              (
                await (
                  await planning()
                ).archiveMilestone(rest[0], crypto.randomUUID())
              ).record,
              "milestone",
            ),
          },
          modeFor(parsed),
        );
      }
      return failure("usage", planningFallback);
    }
    if (arguments_[0] === "search" && arguments_[1]) {
      const parsed = flags(arguments_.slice(2));
      if (!parsed || !only(parsed, ["--all"]))
        return usageFailure(
          parsed,
          ["--all"],
          "search accepts --all, --json, and --plain.",
        );
      const found = await reading({
        kind: "list",
        reads: inFolders(
          ...TASK_FOLDERS,
          ...(parsed.values.has("--all") ? ["planning.json"] : []),
        ),
      });
      if (!parsed.values.has("--all"))
        return output(
          await dispatchTrackerTaskCommand(await taskService(found), {
            command: "search",
            query: arguments_[1],
          }),
          modeFor(parsed),
        );
      const [tasks, planning] = await Promise.all([
        dispatchTrackerTaskCommand(await taskService(found), {
          command: "search",
          query: arguments_[1],
        }),
        (await planningService(found)).search(arguments_[1]),
      ]);
      return output(
        {
          schemaVersion: 1,
          kind: "search.results",
          data: {
            tasks: tasks.data,
            milestones: planning.milestones.map((record) =>
              cleanRecordForDisplay(record, "milestone"),
            ),
            decisions: planning.decisions.map((record) =>
              cleanRecordForDisplay(record, "decision"),
            ),
          },
        },
        modeFor(parsed),
      );
    }
    if (arguments_[0] === "draft") {
      const action = arguments_[1];
      const rest = arguments_.slice(2);
      const draftActions = [
        "create",
        "view",
        "edit",
        "promote",
        "archive",
        "restore",
      ];
      if (draftActions.includes(action ?? "")) {
        const refused = flagShapedPositional(
          `draft ${action}`,
          rest[0],
          action === "create" ? "title" : "draft id",
        );
        if (refused) return refused;
      }
      const parsed = flags(
        rest.slice(draftActions.includes(action ?? "") ? 1 : 0),
        action === "create"
          ? ["--label", "--doc"]
          : action === "edit"
            ? ["--add-label", "--remove-label", "--doc"]
            : [],
      );
      if (!action || !parsed)
        return failure("usage", "draft requires a valid action.");
      const tasks = lazily(taskService);
      const draftFallback =
        "draft action is invalid or missing required arguments.";
      if (action === "list") {
        if (!only(parsed, ["--include-archived"]))
          return usageFailure(parsed, ["--include-archived"], draftFallback);
        const listed = parsed.values.has("--include-archived")
          ? DRAFT_FOLDERS
          : (["drafts"] as const);
        const stored = await taskService(
          await reading({
            kind: "list",
            reads: inFolders(...DRAFT_FOLDERS),
            lists: inFolders(...listed),
          }),
        );
        return output(
          {
            schemaVersion: 1,
            kind: "draft.list",
            data: (
              await stored.listDrafts(parsed.values.has("--include-archived"))
            ).map((record) =>
              cleanRecordForDisplay(flattenLocatedDraft(record), "draft"),
            ),
          },
          modeFor(parsed),
        );
      }
      if (action === "view" && rest[0]) {
        if (!only(parsed, [])) return usageFailure(parsed, [], draftFallback);
        const stored = await taskService(
          await reading({
            kind: "view",
            reads: inFolders(...DRAFT_FOLDERS),
            wanted: rest[0],
          }),
        );
        const viewed = await stored.viewDraft(rest[0]);
        return output(
          {
            schemaVersion: 1,
            kind: "draft.view",
            data: {
              ...cleanRecordForDisplay(flattenLocatedDraft(viewed), "draft"),
              revision: draftRevision(viewed),
            },
          },
          modeFor(parsed),
        );
      }
      if (action === "create" && rest[0]) {
        const createFlags = [
          "--id",
          "--description",
          "--label",
          "--doc",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, createFlags))
          return usageFailure(parsed, createFlags, draftFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            "Draft writes require an explicit actor declaration.",
          );
        await (await tasks()).assertNotNewerBeforeId();
        const allocation = await idForCreate(one(parsed, "--id"), async () =>
          nextDraftId(
            await tasks(),
            git,
            await resolvedRoot(),
            await resolvedCommonDirectory(),
          ),
        );
        const data = recordFromMutation(
          await (await tasks()).createDraft(
            allocation.id,
            {
              title: rest[0],
              description: one(parsed, "--description"),
              labels: parsed.values.get("--label"),
              documentation: parsed.values.get("--doc"),
            },
            crypto.randomUUID(),
          ),
          "draft",
        );
        return withAllocationNotice(
          output(
            {
              schemaVersion: 1,
              kind: "draft.created",
              data: cleanRecordForDisplay(data, "draft"),
            },
            modeFor(parsed),
          ),
          allocation,
        );
      }
      if ((action === "edit" || action === "restore") && rest[0]) {
        const editFlags =
          action === "edit"
            ? [
                "--title",
                "--description",
                "--add-label",
                "--remove-label",
                "--doc",
              ]
            : [];
        const draftWriteFlags = [
          ...editFlags,
          "--if-revision",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, draftWriteFlags))
          return usageFailure(parsed, draftWriteFlags, draftFallback);
        if (
          action === "edit" &&
          !editFlags.some((flag) => parsed.values.has(flag))
        )
          return failure(
            "usage",
            `Nothing to change: give at least one of ${editFlags.join(", ")}.`,
          );
        if (!actor(parsed))
          return failure(
            "denied",
            "Draft writes require an explicit actor declaration.",
          );
        const drafts = await createDraftService(await resolvedRoot());
        const ifRevision = one(parsed, "--if-revision");
        const data = recordFromMutation(
          action === "edit"
            ? await drafts.edit(
                rest[0],
                {
                  title: one(parsed, "--title"),
                  description: one(parsed, "--description"),
                  addLabels: parsed.values.get("--add-label"),
                  removeLabels: parsed.values.get("--remove-label"),
                  documentation: parsed.values.get("--doc"),
                },
                crypto.randomUUID(),
                ifRevision,
              )
            : await drafts.restore(rest[0], crypto.randomUUID(), ifRevision),
          "draft",
        );
        return output(
          {
            schemaVersion: 1,
            kind: action === "edit" ? "draft.updated" : "draft.restored",
            data: shownDraft(data),
          },
          modeFor(parsed),
        );
      }
      if (action === "promote" && rest[0]) {
        const promoteFlags = [
          "--task-id",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, promoteFlags))
          return usageFailure(parsed, promoteFlags, draftFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            "Draft writes require an explicit actor declaration.",
          );
        await (await tasks()).assertNotNewerBeforeId({ draftId: rest[0] });
        const allocation = await idForCreate(
          one(parsed, "--task-id"),
          async () =>
            nextTaskId(
              await tasks(),
              await usableTaskIdPrefix(),
              git,
              await resolvedRoot(),
              await resolvedCommonDirectory(),
            ),
        );
        const data = recordFromMutation(
          await (await tasks()).promoteDraft(
            rest[0],
            allocation.id,
            crypto.randomUUID(),
          ),
          "task",
        );
        return withAllocationNotice(
          output(
            {
              schemaVersion: 1,
              kind: "draft.promoted",
              data: cleanRecordForDisplay(withoutComputedFields(data), "task"),
            },
            modeFor(parsed),
          ),
          allocation,
        );
      }
      if (action === "archive" && rest[0]) {
        const archiveFlags = ["--actor", "--actor-kind", "--accountable-human"];
        if (!only(parsed, archiveFlags))
          return usageFailure(parsed, archiveFlags, draftFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            "Draft writes require an explicit actor declaration.",
          );
        const data = recordFromMutation(
          await (await tasks()).archiveDraft(rest[0], crypto.randomUUID()),
          "draft",
        );
        return output(
          {
            schemaVersion: 1,
            kind: "draft.archived",
            data: shownDraft(data),
          },
          modeFor(parsed),
        );
      }
      return failure("usage", draftFallback);
    }
    if (arguments_[0] === "question") {
      const action = arguments_[1];
      const rest = arguments_.slice(2);
      if (["answer", "withdraw", "view"].includes(action ?? "")) {
        const refused = flagShapedPositional(
          `question ${action}`,
          rest[0],
          "question id",
        );
        if (refused) return refused;
      }
      const positional = ["answer", "withdraw", "view"].includes(action ?? "");
      const parsed = flags(
        positional ? rest.slice(1) : rest,
        action === "ask" ? ["--option", "--blocks"] : [],
      );
      if (!action || !parsed)
        return failure("usage", "question requires a valid action.");
      const questions = lazily(questionService);
      const questionFallback =
        "question action is invalid or missing required arguments.";
      if (action === "list") {
        const listFlags = ["--status"];
        if (!only(parsed, listFlags))
          return usageFailure(parsed, listFlags, questionFallback);
        const stored = await questionService(
          await reading({ kind: "list", reads: inFolders("questions") }),
        );
        return output(
          {
            schemaVersion: 1,
            kind: "question.list",
            data: (await stored.list(one(parsed, "--status"))).map((record) =>
              cleanRecordForDisplay(record, "question"),
            ),
          },
          modeFor(parsed),
        );
      }
      if (action === "view" && rest[0]) {
        if (!only(parsed, []))
          return usageFailure(parsed, [], questionFallback);
        const stored = await questionService(
          await reading({
            kind: "view",
            reads: inFolders("questions"),
            wanted: rest[0],
          }),
        );
        return output(
          {
            schemaVersion: 1,
            kind: "question.view",
            data: questionViewData(await stored.view(rest[0])),
          },
          modeFor(parsed),
        );
      }
      if (action === "ask") {
        const askFlags = [
          "--id",
          "--title",
          "--context",
          "--option",
          "--recommend",
          "--blocks",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, askFlags))
          return usageFailure(parsed, askFlags, questionFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            "Question writes require an explicit actor declaration.",
          );
        const title = one(parsed, "--title");
        if (!title) return failure("usage", questionFallback);
        const explicitId = one(parsed, "--id");
        const allocation = await idForCreate(explicitId, async () =>
          nextQuestionId(
            await questions(),
            git,
            await resolvedRoot(),
            await resolvedCommonDirectory(),
          ),
        );
        const blocks = parsed.values.get("--blocks");
        const askInput = {
          title,
          context: one(parsed, "--context"),
          options: (parsed.values.get("--option") ?? []).map(
            parseQuestionOption,
          ),
          recommended: one(parsed, "--recommend"),
          createdAt: new Date().toISOString(),
        };
        const asked = blocks
          ? await (await createAskAndBlock(await resolvedRoot()))({
              id: allocation.id,
              explicit: explicitId !== undefined,
              input: askInput,
              blocks,
              actorId: writeActor.id,
            })
          : {
              question: await (await questions()).ask(
                allocation.id,
                askInput,
                explicitId !== undefined,
              ),
              blocks: undefined,
            };
        return withAllocationNotice(
          output(
            {
              schemaVersion: 1,
              kind: "question.asked",
              data: cleanRecordForDisplay(asked.question, "question"),
            },
            modeFor(parsed),
            [],
            { blocks: asked.blocks },
          ),
          allocation,
        );
      }
      if (action === "answer" && rest[0]) {
        const answerFlags = [
          "--choice",
          "--text",
          "--via",
          "--if-revision",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, answerFlags))
          return usageFailure(parsed, answerFlags, questionFallback);
        const writeActor = actor(parsed);
        // QCLI-445: the CLI half of the design's forgery guard -- an answer is
        // the operator's own, so only a `human` actor may record one.
        if (writeActor?.kind !== "human")
          return failure(
            "denied",
            "A question answer must record a human actor: pass --actor <operator id> --actor-kind human.",
          );
        const choice = one(parsed, "--choice");
        const text = one(parsed, "--text");
        if (choice === undefined && text === undefined)
          return failure("usage", questionFallback);
        const via = one(parsed, "--via");
        const data = await (await questions()).answer(
          rest[0],
          {
            ...(choice !== undefined ? { choice } : {}),
            ...(text !== undefined ? { text } : {}),
            actor: writeActor.id,
            ...(via !== undefined ? { via } : {}),
            answeredAt: new Date().toISOString(),
          },
          one(parsed, "--if-revision"),
        );
        return output(
          {
            schemaVersion: 1,
            kind: "question.answered",
            data: cleanRecordForDisplay(data, "question"),
          },
          modeFor(parsed),
        );
      }
      if (action === "withdraw" && rest[0]) {
        const withdrawFlags = [
          "--reason",
          "--if-revision",
          "--actor",
          "--actor-kind",
          "--accountable-human",
        ];
        if (!only(parsed, withdrawFlags))
          return usageFailure(parsed, withdrawFlags, questionFallback);
        const writeActor = actor(parsed);
        if (!writeActor)
          return failure(
            "denied",
            "Question writes require an explicit actor declaration.",
          );
        const reason = one(parsed, "--reason");
        if (!reason) return failure("usage", questionFallback);
        const data = await (await questions()).withdraw(
          rest[0],
          {
            reason,
            actor: writeActor.id,
            withdrawnAt: new Date().toISOString(),
          },
          one(parsed, "--if-revision"),
        );
        return output(
          {
            schemaVersion: 1,
            kind: "question.withdrawn",
            data: cleanRecordForDisplay(data, "question"),
          },
          modeFor(parsed),
        );
      }
      return failure("usage", questionFallback);
    }
    if (arguments_[0] !== "task")
      return failure("usage", `Unknown or missing ${COMMAND_NAME} command.`);
    const command = arguments_[1];
    const rest = arguments_.slice(2);
    if (
      [
        "create",
        "view",
        "edit",
        "complete",
        "archive",
        "pause",
        "start",
        "demote",
        "close",
        "block",
        "unblock",
      ].includes(command ?? "")
    ) {
      const refused = flagShapedPositional(
        `task ${command}`,
        rest[0],
        command === "create" ? "title" : "task id",
      );
      if (refused) return refused;
    }
    if (
      ["complete", "archive", "pause", "start"].includes(command ?? "") &&
      rest[0]
    ) {
      const parsed = flags(rest.slice(1));
      // QCLI-270: `--final-summary` is complete-only -- archive/pause/start
      // have no terminal "how did this go" question, so widening their
      // allowed set too would just make it silently accepted and dropped.
      const allowedFlags =
        command === "complete"
          ? [
              "--final-summary",
              "--actor",
              "--actor-kind",
              "--accountable-human",
            ]
          : command === "archive"
            ? [
                // QCLI-423: archive alone gains the guarded precondition;
                // complete/pause/start stay unguarded until that scope is
                // decided.
                "--if-revision",
                "--actor",
                "--actor-kind",
                "--accountable-human",
              ]
            : ["--actor", "--actor-kind", "--accountable-human"];
      if (!parsed || !only(parsed, allowedFlags))
        return usageFailure(
          parsed,
          allowedFlags,
          `task ${command} requires a reference and an explicit actor.`,
        );
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      const tasks = await taskService();
      // QCLI-270: a final summary written as part of completion is a plain
      // replace, matching `task edit --final-summary` -- not the
      // clear/append vocabulary, which stays edit-only.
      const finalSummary =
        command === "complete" ? one(parsed, "--final-summary") : undefined;
      // QCLI-269: these five lifecycle commands build their envelope directly
      // rather than through dispatchTrackerTaskCommand, so the same
      // presentation-only `position` field it adds to every checklist item
      // has to be applied here too, or task.completed/archived/paused/started
      // would silently fall back to the bare 0-based `index`.
      const mutation =
        command === "complete"
          ? await tasks.complete(rest[0], crypto.randomUUID(), finalSummary)
          : command === "archive"
            ? await tasks.archive(rest[0], crypto.randomUUID(), {
                // QCLI-423: absent flag keeps today's unguarded behaviour.
                ifRevision: one(parsed, "--if-revision"),
              })
            : command === "pause"
              ? await tasks.pause(rest[0], crypto.randomUUID())
              : await tasks.start(rest[0], crypto.randomUUID());
      const data = withCheckPositions(recordFromMutation(mutation, "task"));
      const kind = command === "start" ? "task.started" : `task.${command}d`;
      // QCLI-252 / QCLI-336: acceptance criteria and definition-of-done stay
      // advisory at completion -- an honestly-unchecked item is not a defect
      // to force closed -- but a completion that leaves items unchecked must
      // say so rather than exit clean and silent. `data.unresolvedAtCompletion`
      // is now persisted by `tasks.complete()` itself, computed from the same
      // checklist state this reads; the CLI only decides whether the
      // complete-specific stderr warning applies. Archive/pause/start have no
      // terminal "was this actually finished" question, so the warning is
      // deliberately complete-only -- the persisted field itself is not
      // suppressed on those, so archiving an already-completed task keeps it.
      const unresolved =
        command === "complete" ? data.unresolvedAtCompletion : undefined;
      const mode = modeFor(parsed);
      const ended =
        command === "complete" ? await waitingOn(tasks, data) : undefined;
      const notices = taskNotices(
        command === "start" || command === "complete"
          ? [assignedToOthers(data, writeActor)]
          : [],
        ended && { taskId: data.id, waiting: ended.waiting },
      );
      const result = output(
        { schemaVersion: 1, kind, data },
        mode,
        [],
        notices.extras,
      );
      // QCLI-311 / QCLI-412: guidance for whoever writes the commit that
      // carries the move, so it rides the human surface only -- the JSON
      // envelope keeps its exact shape with no added field. Driven by the
      // mutation's own relocatedTo, so `pause`/`start`, which never relocate,
      // print nothing here.
      const rendered =
        mode !== "json" && mutation.kind === "success" && mutation.relocatedTo
          ? {
              ...result,
              stdout: `${result.stdout}${await relocationStagingHint(await resolvedRoot(), data, mutation.relocatedTo, RELOCATION_LEAD[command] ?? command)}`,
            }
          : result;
      return withNotices(
        {
          ...rendered,
          stderr: `${ended?.unread ?? ""}${unresolved ? `${completionWarning(data, unresolved)}\n` : ""}`,
        },
        notices,
      );
    }
    if (command === "close" && rest[0]) {
      // QCLI-331: the second terminal status. Built outside the shared
      // dispatcher like complete/demote, so it applies withCheckPositions too.
      const parsed = flags(rest.slice(1));
      const closeFlags = [
        "--resolution",
        "--survivor",
        "--final-summary",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed || !only(parsed, closeFlags))
        return usageFailure(
          parsed,
          closeFlags,
          "task close requires a reference, --resolution <kind>, and an explicit actor.",
        );
      const resolution = one(parsed, "--resolution");
      const kinds: readonly string[] = taskResolutionKinds;
      if (resolution === undefined || !kinds.includes(resolution))
        return failure(
          "usage",
          resolution === undefined
            ? `task close requires --resolution <${kinds.join("|")}>.`
            : `task close --resolution must be one of ${kinds.join(", ")}; got "${resolution}".`,
          {
            hint: "duplicate and superseded also take --survivor <id>, the task that carries the work forward; wont-do takes no survivor.",
          },
        );
      // Decidable from argv alone, so these are usage errors like the other
      // flag-combination checks; the domain enforces the same rule for any
      // non-CLI caller.
      const survivor = one(parsed, "--survivor");
      if (resolution === "wont-do" && survivor !== undefined)
        return failure(
          "usage",
          "task close --resolution wont-do takes no --survivor: nothing carries the work forward. Nothing was written.",
          {
            hint: "If another task does carry it forward, the resolution is duplicate or superseded, not wont-do.",
          },
        );
      if (resolution !== "wont-do" && survivor === undefined)
        return failure(
          "usage",
          `task close --resolution ${resolution} requires --survivor <id>: the task that carries the work forward. Nothing was written.`,
        );
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      const tasks = await taskService();
      const finalSummary = one(parsed, "--final-summary");
      const mutation = await tasks.close(
        rest[0],
        {
          kind: resolution as TaskResolutionKind,
          ...(survivor === undefined ? {} : { survivor }),
          ...(finalSummary === undefined ? {} : { finalSummary }),
        },
        crypto.randomUUID(),
      );
      const data = withCheckPositions(recordFromMutation(mutation, "task"));
      const mode = modeFor(parsed);
      const ended = await waitingOn(tasks, data);
      const notices = taskNotices([assignedToOthers(data, writeActor)], {
        taskId: data.id,
        waiting: ended.waiting,
      });
      const result = output(
        { schemaVersion: 1, kind: "task.closed", data },
        mode,
        [],
        notices.extras,
      );
      // QCLI-412: `close` relocates into .quest/completed/, so it carries the
      // same rename hazard `complete` does. Human surface only, as above.
      const rendered =
        mode !== "json" && mutation.kind === "success" && mutation.relocatedTo
          ? {
              ...result,
              stdout: `${result.stdout}${await relocationStagingHint(await resolvedRoot(), data, mutation.relocatedTo, RELOCATION_LEAD[command] ?? command)}`,
            }
          : result;
      return withNotices({ ...rendered, stderr: ended.unread }, notices);
    }
    if ((command === "block" || command === "unblock") && rest[0]) {
      // QCLI-448: a task names a question id as its blocker. The block is
      // DERIVED at read time -- it is active while the question is open and
      // inactive once the question is answered or withdrawn -- so `unblock`
      // exists only for clearing a block EARLY, while the question is still
      // open. Resolving the question needs neither command.
      const commandName = command === "block" ? "task block" : "task unblock";
      const parsed = flags(rest.slice(1));
      const blockerFlags = [
        "--question",
        "--reason",
        "--if-revision",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed || !only(parsed, blockerFlags))
        return usageFailure(
          parsed,
          blockerFlags,
          `${commandName} requires --question <Q-N> and --reason <text>.`,
        );
      const question = one(parsed, "--question");
      const reason = one(parsed, "--reason");
      if (!question || !reason)
        return failure(
          "usage",
          `${commandName} requires --question <Q-N> and --reason <text>. Nothing was written.`,
          {
            hint:
              command === "block"
                ? `Ask the question first with \`${COMMAND_NAME} question ask\`; --question names its Q-N id.`
                : "Name the question whose block is being cleared; --reason says why the block no longer applies.",
          },
        );
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      const tasks = await taskService();
      const options = { ifRevision: one(parsed, "--if-revision") };
      const mutation =
        command === "block"
          ? await tasks.blockOnQuestion(
              rest[0],
              question,
              writeActor.id,
              crypto.randomUUID(),
              reason,
              options,
            )
          : await tasks.unblockQuestion(
              rest[0],
              question,
              writeActor.id,
              crypto.randomUUID(),
              reason,
              options,
            );
      return output(
        {
          schemaVersion: 1,
          kind: command === "block" ? "task.blocked" : "task.unblocked",
          data: withCheckPositions(recordFromMutation(mutation, "task")),
        },
        modeFor(parsed),
      );
    }
    if (command === "demote" && rest[0]) {
      const parsed = flags(rest.slice(1));
      const demoteFlags = [
        "--to",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed || !only(parsed, demoteFlags))
        return usageFailure(
          parsed,
          demoteFlags,
          "task demote requires a reference, --to <status>, and an explicit actor.",
        );
      const to = one(parsed, "--to");
      if (!to) return failure("usage", "task demote requires --to <status>.");
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      const tasks = await taskService();
      // QCLI-269: same reasoning as the complete/archive/pause/start branch
      // above -- demote also builds its envelope outside the shared
      // dispatcher, so it needs the `position` field applied explicitly too.
      const mutation = await tasks.demote(rest[0], to, crypto.randomUUID());
      const data = withCheckPositions(recordFromMutation(mutation, "task"));
      const mode = modeFor(parsed);
      const result = output(
        { schemaVersion: 1, kind: "task.demoted", data },
        mode,
      );
      // QCLI-412: demote is the conditional case -- it returns a record to
      // .quest/tasks/ only when it was stored outside it, and a demotion that
      // stays put has no rename to stage, so the hint stays silent there.
      return mode !== "json" &&
        mutation.kind === "success" &&
        mutation.relocatedTo
        ? {
            ...result,
            stdout: `${result.stdout}${await relocationStagingHint(await resolvedRoot(), data, mutation.relocatedTo, RELOCATION_LEAD[command] ?? command)}`,
          }
        : result;
    }
    if (command === "status-flow") {
      const parsed = flags(rest);
      if (!parsed || !only(parsed, []))
        return usageFailure(
          parsed,
          [],
          "task status-flow accepts only --json and --plain.",
        );
      return output(
        await dispatchTrackerTaskCommand(await taskService(), { command }),
        modeFor(parsed),
      );
    }
    if (command === "list") {
      const parsed = flags(rest, REPEATABLE_LIST_FLAGS);
      // QCLI-417 / DEC-40: the across-refs view is a different read of the
      // same question (`task list`'s filters compose on it), so it branches
      // before the branch-scoped listing rather than duplicating filtering in
      // a second command.
      // `await` rather than a bare return: runQuest's outer try/catch is what
      // turns a refused filter (an unconfigured --status) into the exit-6
      // diagnostic, and a returned promise's rejection happens AFTER that try
      // block has exited -- it would escape as an uncaught error and exit 1.
      if (parsed?.values.has("--across-refs"))
        return await acrossRefsListing(
          parsed,
          modeFor(parsed),
          await resolvedRoot(),
        );
      const listFlags = [
        "--status",
        "--label",
        "--ready",
        "--exclude-status",
        "--assignee",
        "--unassigned",
        "--milestone",
        "--parent",
        "--priority",
        "--type",
        "--search",
        "--limit",
        "--sort",
        "--include-archived",
        "--unresolved-at-completion",
        "--answered",
        // QCLI-312 / DEC-161: the one projection mechanism.
        "--fields",
      ];
      if (!parsed || !only(parsed, listFlags))
        return usageFailure(
          parsed,
          listFlags,
          "task list received invalid arguments.",
        );
      if (parsed.values.has("--assignee") && parsed.values.has("--unassigned"))
        return failure(
          "usage",
          "task list --assignee and --unassigned cannot be combined.",
        );
      // QCLI-312 / DEC-161. Validated against the fields `quest manifest`
      // advertises for `task list`, so the accepted set and the documented set
      // are one list. An unknown name is a usage failure (exit 2) before any
      // read happens.
      const selectedFields = fieldsValue(
        one(parsed, "--fields"),
        declaredFields("task list"),
        "--fields",
      );
      // OTSK-742: a plain list counts only the folders it lists; `--ready`
      // reads every task folder and the questions.
      const ready = parsed.values.has("--ready");
      const answered = parsed.values.has("--answered");
      const partly = await reading({
        kind: "list",
        reads: inFolders(
          ...TASK_FOLDERS,
          ...(ready || answered ? ["questions"] : []),
        ),
        lists:
          ready || parsed.values.has("--include-archived")
            ? () => true
            : answered
              ? inFolders("tasks", "completed", "questions")
              : inFolders("tasks", "completed"),
      });
      const limit = limitValue(one(parsed, "--limit"));
      let listing = await dispatchTrackerTaskCommand(
        await taskService(partly),
        {
          command,
          status: one(parsed, "--status"),
          labels: parsed.values.get("--label"),
          ready: parsed.values.has("--ready") || undefined,
          excludeStatuses: csvValues(parsed, "--exclude-status"),
          assignees: csvValues(parsed, "--assignee"),
          unassigned: parsed.values.has("--unassigned") || undefined,
          milestoneId: one(parsed, "--milestone"),
          parentId: one(parsed, "--parent"),
          priority: one(parsed, "--priority"),
          types: csvValues(parsed, "--type"),
          search: one(parsed, "--search"),
          // `--answered` filters here, so its limit is applied after it.
          limit: answered ? undefined : limit,
          sort: sortValue(one(parsed, "--sort")),
          includeArchived: parsed.values.has("--include-archived") || undefined,
          unresolvedAtCompletion:
            parsed.values.has("--unresolved-at-completion") || undefined,
        },
      );
      if (answered && listing.kind === "task.list") {
        const questions = await (await questionService(partly)).list();
        listing = {
          ...listing,
          data: answeredSinceLastChange(listing.data, questions).slice(
            0,
            limit,
          ),
        };
      }
      // QCLI-316 / DEC-6. The cross-ref difference is read ONLY when this
      // listing came back empty, and that is a deliberate line rather than a
      // cost dodge. A non-empty list already tells the reader that records
      // exist and that this is a filtered view; an EMPTY one is the case that
      // reads as the check passing rather than as the check not running, and
      // it is the only case where naming what was not read changes what the
      // reader concludes. The branch name is stated either way, because "which
      // object did this answer about" is a question every listing owes an
      // answer to and costs one `rev-parse`.
      const listedTasks = (listing as { readonly data?: readonly unknown[] })
        .data;
      const listingIsEmpty =
        Array.isArray(listedTasks) && listedTasks.length === 0;
      const listingRoot = await resolvedRoot();
      const unseenTaskIds = listingIsEmpty
        ? await taskRecordIdsOnOtherRefs(git, listingRoot)
        : null;
      // `scope` is computed from the UNPROJECTED listing; the projection below
      // preserves the array's order and length, so the branch notice and the
      // empty-listing half are unaffected by `--fields`.
      const scope = {
        branch: await git.currentBranch(listingRoot),
        otherRefsRead: unseenTaskIds !== null,
        ...(unseenTaskIds === null ? {} : { unseenTaskIds }),
      };
      if (selectedFields === undefined)
        return output(listing, modeFor(parsed), [], { scope });
      // QCLI-312 / DEC-161: project each record to EXACTLY the named top-level
      // fields, in the caller's order, through the ONE shared projection
      // (QCLI-462). `task list` has NO field-level bound -- its `--limit`
      // bounds the ARRAY of records, not a field -- so it passes no
      // bound-marker map and its output is exactly the named keys, unchanged.
      // The success envelope is otherwise unchanged (`scope` rides after
      // `data`).
      const rows = (listedTasks ?? []).map((task) =>
        projectFields(task as Record<string, unknown>, selectedFields),
      );
      return output(
        { ...(listing as Record<string, unknown>), data: rows },
        modeFor(parsed),
        [],
        { scope },
        () => renderTabSeparatedRows(rows, selectedFields),
      );
    }
    if (command === "view" && rest[0]) {
      const parsed = flags(rest.slice(1));
      // QCLI-519 / DEC-206 (c3): `--ref <ref>` reads the record as it exists
      // at that git ref instead of in the working tree.
      const viewFlags = ["--max-notes", "--fields", "--ref"];
      if (!parsed || !only(parsed, viewFlags))
        return usageFailure(
          parsed,
          viewFlags,
          "task view received invalid arguments.",
        );
      // QCLI-291 / DEC-161: the SAME `--fields` projection `task list` takes
      // (QCLI-312), validated against `task view`'s own manifest-advertised
      // fields. Parsed and validated here so an unknown name is a usage failure
      // (exit 2) before any read. The projection is applied here, at the CLI
      // boundary, to the record the command returns -- which has already
      // composed in --max-notes inside the command layer (or, for `--ref`,
      // just below), so the note cap runs first and the projection second.
      const selectedFields = fieldsValue(
        one(parsed, "--fields"),
        declaredFields("task view"),
        "--fields",
      );
      const maxNotes = maxNotesValue(one(parsed, "--max-notes"));
      const ref = one(parsed, "--ref");
      if (ref !== undefined && isAddress(ref))
        return failure("usage", REF_IS_AN_ADDRESS);
      let extras: EnvelopeExtras = {};
      let response: Awaited<ReturnType<typeof dispatchTrackerTaskCommand>>;
      if (ref === undefined) {
        const one = await reading({
          kind: "view",
          reads: inFolders(...TASK_FOLDERS),
          wanted: rest[0],
        });
        response = await dispatchTrackerTaskCommand(await taskService(one), {
          command,
          reference: rest[0],
          maxNotes,
        });
      } else {
        // QCLI-519: the same `data` shape `task view` returns, built from the
        // record read AT THE REF. The commit the ref resolved to rides beside
        // `data` as `ref` provenance, never inside it, so every caller that
        // already decodes `task.view` needs no second decoder. The three
        // failures are deliberate exit codes rather than one catch-all: an id
        // absent at the ref and a ref that does not resolve are BOTH "not
        // found" to the caller's argv, while a tree or record that could not
        // be read is `drift` -- the same split `task list --across-refs`
        // makes, and for the same reason (an unreadable tree must never read
        // as an empty one).
        let atRef: Awaited<ReturnType<typeof readTaskAtRef>>;
        try {
          atRef = await readTaskAtRef({
            git,
            repositoryPath: await resolvedRoot(),
            reference: rest[0],
            ref,
            report: await reading({
              kind: "view",
              reads: inFolders(...TASK_FOLDERS),
              wanted: rest[0],
            }),
          });
        } catch (error) {
          if (error instanceof RefNotResolvableError)
            return failure("not_found", error.message, {
              hint: `Name a ref this repository holds. The read does not fetch, so a ref that exists only on the remote must be fetched first (or read through \`${COMMAND_NAME} task list --across-refs\`).`,
              // QCLI-519 round 1 (MINOR 2): both not_founds share
              // `error_type`, and the distinguishing token used to live only
              // in prose. `code` lets a caller branch without parsing it.
              input: { ref: error.ref, code: "ref_not_resolvable" },
            });
          if (error instanceof TaskNotFoundAtRefError)
            return failure("not_found", error.message, {
              hint: `Check the id against that ref: \`${COMMAND_NAME} task view <id> --ref <ref>\` reads only the records the ref carries, so a task created in this checkout and not yet committed there is absent.`,
              input: {
                reference: error.reference,
                ref: error.ref,
                sha: error.sha,
                code: "task_not_found",
              },
            });
          if (error instanceof RefRecordDuplicateError)
            return failure("drift", error.message, {
              hint: "One ref carries the same id twice, which every other command refuses; fix the duplicate in that ref before reading it.",
              input: {
                ref: error.ref,
                sha: error.sha,
                id: error.id,
                // Both paths, so a reader can act on it without a second
                // command (round-1 review, MINOR 4).
                paths: error.paths,
              },
            });
          if (error instanceof RefRecordsUnreadableError)
            return failure("drift", error.message, {
              hint: "Nothing was written. Retry the read; if it keeps failing, the ref's data-directory tree is damaged and the sha in the message is the tree to inspect.",
              input: { ref: error.ref, sha: error.sha },
            });
          throw error;
        }
        // The ref exactly as the caller spelled it, plus the commit it
        // resolved to -- an answer about `HEAD~2` should say so, not only name
        // a sha.
        extras = { ref: { ref, sha: atRef.sha } };
        const recorded = withNoteCap(
          {
            ...withCheckPositions(atRef.task),
            path: atRef.task.path,
            revision: atRef.revision,
          },
          maxNotes,
        );
        response = { schemaVersion: 1, kind: "task.view", data: recorded };
      }
      if (selectedFields === undefined)
        return output(response, modeFor(parsed), [], extras);
      // QCLI-291 / DEC-161: project `data` (the post-cap record) to EXACTLY the
      // named top-level fields, in the caller's order, through the SAME shared
      // projection `task list --fields` uses (QCLI-462) -- so the bound-marker
      // rule below is one code path, and the two commands behave identically.
      // The marker is ACTIVE only when --max-notes was supplied, which is
      // exactly when the command layer put `notesOmitted` in `data`; its value
      // is COPIED from the record, never recomputed. The marker is a
      // JSON-side sibling, never a TAB-separated column (DEC-161 (h)).
      const record = (response as { readonly data: Record<string, unknown> })
        .data;
      const projected = projectFields(
        record,
        selectedFields,
        parsed.values.has("--max-notes")
          ? { implementationNotes: "notesOmitted" }
          : {},
      );
      return output(
        { ...response, data: projected },
        modeFor(parsed),
        [],
        extras,
        () => renderTabSeparatedRows([projected], selectedFields),
      );
    }
    if (command === "binding") {
      const parsed = flags(rest);
      const bindingFlagNames = [
        "--task",
        "--claim-or-correlation",
        "--holder",
        "--repository",
        "--base",
        "--settlement",
      ] as const;
      // Non-TTY stdin is piped input. Piped transport requires the exact
      // envelope and NO binding flag; a complete flag set over an empty or
      // closed pipe remains the legacy flag-driven form (AC byte-compat).
      const stdinIsPiped = stdinIsTty !== true;
      const suppliedBindingFlags = parsed
        ? bindingFlagNames.filter((flag) => one(parsed, flag) !== undefined)
        : [];
      let pipedBody: string | null = null;
      if (stdinIsPiped) {
        pipedBody = await Bun.stdin.text();
        if (suppliedBindingFlags.length > 0 && pipedBody.trim() !== "") {
          return failure(
            "usage",
            "task binding accepts either the piped stdin request envelope alone or the complete --task/--claim-or-correlation/--holder/--repository/--base/--settlement flag set, never both.",
          );
        }
      }
      const flagsIncomplete =
        !parsed ||
        (suppliedBindingFlags.length > 0 &&
          bindingFlagNames.some((flag) => one(parsed, flag) === undefined));
      const bindingAllowedFlags = ["--contract", ...bindingFlagNames];
      if (
        !parsed ||
        !only(parsed, bindingAllowedFlags) ||
        !one(parsed, "--contract") ||
        flagsIncomplete
      )
        return usageFailure(
          parsed,
          bindingAllowedFlags,
          "task binding requires --contract plus either the piped stdin request envelope alone or all of --task/--claim-or-correlation/--holder/--repository/--base/--settlement.",
        );
      const stdinTransport = stdinIsPiped && suppliedBindingFlags.length === 0;
      const root = await resolvedRoot();
      // No mutable pre-snapshot task read: the raw reference is resolved
      // entirely inside the immutable revision-pinned snapshot model.
      const bindingService = new OpumAgentWorkflowBindingService(
        await createTaskBindingModel(root),
      );
      let envelopeTaskId = one(parsed, "--task") ?? "";
      let envelopeRequestId = crypto.randomUUID().replaceAll("-", "");
      let deriveAssertionsFromRecord = false;
      let stdinCorrelation: string | undefined;
      if (stdinTransport) {
        // The deployed opum-agent facade writes the exact request envelope to
        // stdin; parse and validate it strictly before any resolution.
        let parsedEnvelope: unknown;
        try {
          parsedEnvelope = parseStrictJson(pipedBody ?? "");
        } catch {
          return failure("drift", "OPUM_WORKFLOW_QUEST_INCOMPATIBLE", {
            input: { code: "OPUM_WORKFLOW_QUEST_INCOMPATIBLE" },
          });
        }
        // Facade transport compatibility: the deployed opum-agent facade
        // appends its claim-or-correlation reference to the piped envelope.
        // Lift that one transport field out before the strict domain
        // validation so the normative four-key envelope is what the domain
        // contract sees; the reference feeds the relationship lookup only.
        if (
          parsedEnvelope !== null &&
          typeof parsedEnvelope === "object" &&
          !Array.isArray(parsedEnvelope) &&
          "claimOrCorrelation" in parsedEnvelope
        ) {
          const { claimOrCorrelation: correlation, ...remainder } =
            parsedEnvelope as Record<string, unknown>;
          if (typeof correlation !== "string") {
            return failure("drift", "OPUM_WORKFLOW_QUEST_INCOMPATIBLE", {
              input: { code: "OPUM_WORKFLOW_QUEST_INCOMPATIBLE" },
            });
          }
          stdinCorrelation = correlation;
          parsedEnvelope = remainder;
        }
        let checked: ReturnType<typeof parseTaskBindingRequestV1>;
        try {
          checked = parseTaskBindingRequestV1(parsedEnvelope);
        } catch (error) {
          if (!(error instanceof OpumAgentWorkflowError)) throw error;
          return failure("drift", error.code, {
            input: { code: error.code },
          });
        }
        envelopeTaskId = checked.taskId;
        envelopeRequestId = checked.requestId;
        deriveAssertionsFromRecord = true;
      }
      let response: QuestTaskBindingV1Response;
      try {
        response = await bindingService.bind({
          contract: one(parsed, "--contract") ?? "",
          taskId: envelopeTaskId,
          claimOrCorrelationId:
            stdinCorrelation ??
            one(parsed, "--claim-or-correlation") ??
            envelopeTaskId,
          holder: one(parsed, "--holder") ?? "",
          repositoryId: one(parsed, "--repository") ?? "",
          baseRef: one(parsed, "--base") ?? "",
          settlementRef: one(parsed, "--settlement") ?? "",
          requestId: envelopeRequestId,
          deriveAssertionsFromRecord,
        });
      } catch (error) {
        if (!(error instanceof OpumAgentWorkflowError)) throw error;
        const errorType =
          error.code === "OPUM_WORKFLOW_QUEST_ABSENT"
            ? "not_found"
            : error.code === "OPUM_WORKFLOW_QUEST_INCOMPATIBLE"
              ? "drift"
              : "conflict";
        return failure(errorType, error.code, {
          input: { code: error.code },
        });
      }
      if (resolvedModes.json || parsed?.json) {
        // The public v1 surface prints the exact binding envelope on stdout.
        return {
          stdout: `${JSON.stringify(response)}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      const lines = [
        `contract ${response.contract}`,
        `selectedVersion ${response.selectedVersion}`,
        `requestId ${response.requestId}`,
        `taskId ${response.taskId}`,
        `repositoryId ${response.repositoryId}`,
        `holder ${response.holder}`,
        `taskState ${response.taskState}`,
        `relationshipKind ${response.relationshipKind}`,
        `relationshipId ${response.relationshipId}`,
        `relationshipState ${response.relationshipState}`,
        `baseRef ${response.baseRef}`,
        `settlementRef ${response.settlementRef}`,
        `issuedAt ${response.issuedAt}`,
        `expiresAt ${response.expiresAt}`,
      ];
      return {
        stdout:
          modeFor(parsed) === "plain"
            ? `${lines.join("\n")}\n`
            : `${lines.join("\n")}\n`,
        stderr: "",
        exitCode: 0,
      };
    }
    if (command === "create" && rest[0]) {
      const title = rest[0];
      const parsed = flags(rest.slice(1), REPEATABLE_CREATE_FLAGS);
      const createFlags = [
        "--id",
        "--summary",
        "--description",
        "--label",
        "--doc",
        "--priority",
        "--type",
        "--ordinal",
        "--alias",
        "--acceptance-criteria",
        "--definition-of-done",
        "--plan",
        "--implementation-notes",
        "--comments",
        "--assignee",
        "--reference",
        "--modified-file",
        "--dependency",
        "--parent",
        "--milestone",
        "--final-summary",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed || !only(parsed, createFlags))
        return usageFailure(
          parsed,
          createFlags,
          "task create received invalid arguments.",
        );
      for (const flag of [
        "--label",
        "--doc",
        "--alias",
        "--assignee",
        "--reference",
        "--modified-file",
        "--dependency",
      ] as const)
        rejectArrayLookingValue(flag, parsed.values.get(flag));
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      const tasks = await taskService();
      // QCLI-346. `task_already_exists` covers two cases with OPPOSITE
      // remedies, and the generic handler below maps both to the retryable
      // one. An AUTO-ALLOCATED id losing a race to a concurrent writer is a
      // genuine conflict -- retrying recomputes a fresh id and succeeds. An
      // id the caller supplied with `--id` is fixed, so the same retry can
      // never succeed, and the contract's "re-read and retry" hint sends
      // them round a loop forever (reported by opum-cli-e2e, who followed it
      // three times). Only this call site knows which case it is, because
      // `create()` receives an already-resolved id, so the distinction is
      // drawn here rather than in the application layer.
      const explicitId = one(parsed, "--id");
      // OTSK-740: before an id is reserved.
      await tasks.assertNotNewerBeforeId({
        milestoneId: one(parsed, "--milestone"),
      });
      const allocation = await idForCreate(explicitId, async () =>
        nextTaskId(
          tasks,
          await usableTaskIdPrefix(),
          git,
          await resolvedRoot(),
          await resolvedCommonDirectory(),
        ),
      );
      const createId = allocation.id;
      let created: Awaited<ReturnType<typeof dispatchTrackerTaskCommand>>;
      try {
        created = await dispatchTrackerTaskCommand(tasks, {
          command,
          id: createId,
          operationId: crypto.randomUUID(),
          actor: writeActor,
          input: {
            title,
            summary: one(parsed, "--summary"),
            description: one(parsed, "--description"),
            labels: parsed.values.get("--label"),
            documentation: parsed.values.get("--doc"),
            priority: one(parsed, "--priority"),
            type: one(parsed, "--type"),
            ordinal: ordinalValue(one(parsed, "--ordinal")),
            aliases: parsed.values.get("--alias"),
            acceptanceCriteria: checkListValue(parsed, "--acceptance-criteria"),
            definitionOfDone: checkListValue(parsed, "--definition-of-done"),
            plan: stringValue(parsed, "--plan"),
            implementationNotes: stringValue(parsed, "--implementation-notes"),
            comments: commentsValue(parsed, "--comments"),
            assignees: parsed.values.get("--assignee"),
            references: parsed.values.get("--reference"),
            modifiedFiles: parsed.values.get("--modified-file"),
            dependencies: parsed.values.get("--dependency"),
            parentId: one(parsed, "--parent"),
            milestoneId: one(parsed, "--milestone"),
            finalSummary: one(parsed, "--final-summary"),
          },
        });
      } catch (error) {
        if (
          explicitId === undefined ||
          !(error instanceof Error) ||
          error.message !== "task_already_exists"
        )
          throw error;
        // Name WHERE the id is held. A completed or archived holder does not
        // appear in `task list`, which is why the reporter's workspace looked
        // empty and `doctor` stayed healthy -- they found it by listing
        // `.quest/archive/` on a hunch. `viewWithPath` resolves across every
        // retention location, so the path is the answer to "taken by what?".
        const heldAt = await tasks
          .viewWithPath(explicitId)
          .then((held) => held.path)
          .catch(() => undefined);
        return failure(
          "validation",
          `Task id ${explicitId} is already in use.`,
          {
            hint: heldAt
              ? `It is held by the record at ${heldAt}. A completed or archived record is not shown by \`${COMMAND_NAME} task list\`, so the id can be taken in a workspace that looks empty. Choose a different id, or omit --id to have one allocated.`
              : "Choose a different id, or omit --id to have one allocated.",
            input: { id: explicitId, ...(heldAt ? { heldAt } : {}) },
          },
        );
      }
      return withAllocationNotice(output(created, modeFor(parsed)), allocation);
    }
    if (command === "edit-batch") {
      // QCLI-122 public batch boundary (strict JSONL per FMC 05fe52e8):
      // malformed/unknown/managed content fails at parse time or becomes a
      // documented per-item error — never a silent successful no-op.
      const parsed = flags(rest, REPEATABLE_EDIT_BATCH_FLAGS);
      const editBatchFlags = [
        "--file",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed || !only(parsed, editBatchFlags))
        return usageFailure(
          parsed,
          editBatchFlags,
          "task edit-batch requires exactly one --file pointing at a JSONL operations file plus --actor/--actor-kind.",
        );
      const filePath = one(parsed, "--file");
      if (!filePath)
        return failure(
          "usage",
          "task edit-batch requires --file <operations.jsonl>.",
        );
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch {
        return failure(
          "not_found",
          `Operations file is not readable: ${filePath}`,
        );
      }
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      // Empty file is a public no-op: zero items plus the authoritative
      // revision, no lock/journal/mutation (QCLI-122 third pass #8).
      if (lines.length === 0) {
        return output(
          await dispatchTrackerTaskCommand(await taskService(), {
            command,
            actor: writeActor,
            items: [],
          }),
          modeFor(parsed),
        );
      }
      // Allowed patch keys come straight from the published manifest entry so
      // the CLI cannot drift from the public contract.
      const manifestEntry = commandManifest.commands.find(
        (entry: { name: string }) => entry.name === "task edit-batch",
      ) as { fields?: readonly string[] } | undefined;
      const allowedPatchKeys = new Set(manifestEntry?.fields ?? []);
      if (allowedPatchKeys.size === 0) allowedPatchKeys.add("__unavailable__"); // defensive: no-op semantics
      const managedKeys = new Set(["gates", "gateEvents"]);
      const seenOperationIds = new Set<string>();
      const items: unknown[] = [];
      for (const [index, line] of lines.entries()) {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          return failure(
            "usage",
            `Malformed operations JSONL at line ${index + 1}.`,
          );
        }
        const record = value as Record<string, unknown>;
        if (!record || typeof record !== "object" || Array.isArray(record))
          return failure(
            "usage",
            `Invalid operations item at line ${index + 1}: expected an object.`,
          );
        // QCLI-277: `ifRevision` is a per-item precondition, not a task
        // field, so it lives beside `reference`/`operationId` rather than
        // inside `patch` -- same reasoning as keeping `--if-revision`
        // outside `task edit`'s own patch vocabulary below.
        const allowedTop = new Set([
          "reference",
          "operationId",
          "patch",
          "ifRevision",
        ]);
        for (const key of Object.keys(record))
          if (!allowedTop.has(key))
            return failure(
              "usage",
              `Unknown field ${key} in operations item at line ${index + 1}.`,
            );
        const reference =
          typeof record.reference === "string" ? record.reference : undefined;
        if (!reference)
          return failure(
            "usage",
            `Missing reference string in operations item at line ${index + 1}.`,
          );
        if (
          record.ifRevision !== undefined &&
          typeof record.ifRevision !== "string"
        )
          return failure(
            "usage",
            `ifRevision must be a string in operations item at line ${index + 1}.`,
          );
        const operationIdRaw = record.operationId;
        if (
          typeof operationIdRaw !== "string" ||
          operationIdRaw.trim().length === 0
        )
          return failure(
            "usage",
            `Operation id must be a non-empty string in operations item at line ${index + 1}.`,
          );
        if (seenOperationIds.has(operationIdRaw))
          return failure(
            "usage",
            `Duplicate operation id ${operationIdRaw} at line ${index + 1}.`,
          );
        seenOperationIds.add(operationIdRaw);
        const patchValue = record.patch;
        if (
          patchValue !== undefined &&
          (typeof patchValue !== "object" ||
            patchValue === null ||
            Array.isArray(patchValue))
        )
          return failure(
            "usage",
            `Patch must be an object in operations item at line ${index + 1}.`,
          );
        const patchObject = (patchValue as Record<string, unknown>) ?? {};
        for (const [patchKey, fieldValue] of Object.entries(patchObject)) {
          if (managedKeys.has(patchKey) || !allowedPatchKeys.has(patchKey))
            return failure(
              "usage",
              `${managedKeys.has(patchKey) ? "Managed" : "Unknown"} patch key ${patchKey} in operations item at line ${index + 1}.`,
            );
          // QCLI-122 third pass #6: value types must match the published
          // vocabulary — a string never silently char-iterates into a list.
          // QCLI-122 fourth pass #5: complete field grammar — scalar vs
          // list vs checklist-object vs boolean, validated atomically.
          // QCLI-138: index-addressed checklist positions are a number list,
          // so they must be classified before the add|remove string-list rule
          // that removeAcceptanceCriteria would otherwise match.
          const indexListFields = new Set([
            "checkAcceptanceCriteria",
            "uncheckAcceptanceCriteria",
            "removeAcceptanceCriteria",
            "checkDefinitionOfDone",
            "uncheckDefinitionOfDone",
            "removeDefinitionOfDone",
          ]);
          const isListField =
            (/^(add|remove)[A-Z]/.test(patchKey) &&
              !indexListFields.has(patchKey)) ||
            [
              "appendFinalSummary",
              "labels",
              "documentation",
              "plan",
              "implementationNotes",
              "assignees",
              "references",
              "modifiedFiles",
              "dependencies",
            ].includes(patchKey);
          const booleanFields = new Set([
            "clearParent",
            "clearMilestone",
            "clearAcceptanceCriteria",
            "clearDefinitionOfDone",
            "clearFinalSummary",
          ]);
          const checklistFields = new Set([
            "acceptanceCriteria",
            "definitionOfDone",
          ]);
          const commentFields = new Set(["comments", "addComments"]);
          if (booleanFields.has(patchKey)) {
            if (typeof fieldValue !== "boolean")
              return failure(
                "usage",
                `Patch key ${patchKey} must be a boolean in operations item at line ${index + 1}.`,
              );
          } else if (indexListFields.has(patchKey)) {
            if (
              !Array.isArray(fieldValue) ||
              fieldValue.some(
                (entry) =>
                  !Number.isSafeInteger(entry) || (entry as number) < 1,
              )
            )
              return failure(
                "usage",
                `Patch key ${patchKey} must be a list of 1-based positive integers in operations item at line ${index + 1}.`,
              );
          } else if (checklistFields.has(patchKey)) {
            if (
              !Array.isArray(fieldValue) ||
              fieldValue.some(
                (entry) =>
                  !(
                    typeof entry === "string" ||
                    (entry !== null &&
                      typeof entry === "object" &&
                      !Array.isArray(entry) &&
                      typeof (entry as { index?: unknown }).index ===
                        "number" &&
                      typeof (entry as { text?: unknown }).text === "string" &&
                      typeof (entry as { checked?: unknown }).checked ===
                        "boolean")
                  ),
              )
            )
              return failure(
                "usage",
                `Patch key ${patchKey} must be a string or {index,text,checked} list in operations item at line ${index + 1}.`,
              );
            // OTSK-738: only the known fields of a typed item are stored, the
            // same rule as the flag path's parser (shown-only `position`
            // included); stored extras return through the fold by text.
            patchObject[patchKey] = fieldValue.map((entry) =>
              typeof entry === "string"
                ? entry
                : {
                    index: (entry as { index: number }).index,
                    text: (entry as { text: string }).text,
                    checked: (entry as { checked: boolean }).checked,
                  },
            );
          } else if (commentFields.has(patchKey)) {
            if (
              !Array.isArray(fieldValue) ||
              fieldValue.some((entry) => typeof entry !== "object") ||
              fieldValue.some(
                (entry) =>
                  entry !== null &&
                  typeof entry === "object" &&
                  Array.isArray(entry),
              )
            )
              return failure(
                "usage",
                `Patch key ${patchKey} must be a comment object list in operations item at line ${index + 1}.`,
              );
            // OTSK-738: typed comment keys are not stored; stored extras
            // return through the fold by id.
            patchObject[patchKey] = fieldValue.map((entry) => {
              // A null stays, so that only its own item fails.
              if (entry === null) return entry;
              const comment = entry as Record<string, unknown>;
              return {
                id: comment.id,
                authorId: comment.authorId,
                body: comment.body,
                createdAt: comment.createdAt,
              };
            });
          } else if (isListField) {
            if (!Array.isArray(fieldValue))
              return failure(
                "usage",
                `Invalid list value for patch key ${patchKey} in operations item at line ${index + 1}.`,
              );
            if (
              fieldValue.some(
                (entry) =>
                  entry === null ||
                  typeof entry === "object" ||
                  typeof entry === "number" ||
                  typeof entry === "boolean",
              )
            )
              return failure(
                "usage",
                `Invalid list member type for patch key ${patchKey} in operations item at line ${index + 1}.`,
              );
          } else if (patchKey === "status") {
            if (
              typeof fieldValue !== "string" ||
              !["To Do", "In Progress", "Done"].includes(fieldValue)
            )
              return failure(
                "usage",
                `Invalid status value in operations item at line ${index + 1}.`,
                {
                  // QCLI-331: the two off-ladder statuses each have one
                  // command that reaches them; a batch patch is neither.
                  hint: `A batch patch sets only a ladder status ("To Do", "In Progress", "Done"). "Paused" is reached only by \`${COMMAND_NAME} task pause <id>\`, and "Closed" only by \`${COMMAND_NAME} task close <id> --resolution <duplicate|superseded|wont-do>\`.`,
                },
              );
          } else if (patchKey === "ordinal") {
            if (!Number.isFinite(fieldValue))
              return failure(
                "usage",
                `Patch key ordinal must be numeric in operations item at line ${index + 1}.`,
              );
          } else {
            // Default: plain scalar string fields from the manifest.
            if (typeof fieldValue !== "string")
              return failure(
                "usage",
                `Patch key ${patchKey} must be a string in operations item at line ${index + 1}.`,
              );
          }
        }
        items.push(record);
      }
      const batch = items as {
        reference: string;
        operationId?: string;
        patch?: Record<string, unknown>;
        ifRevision?: string;
      }[];
      const tasks = await taskService();
      const before = new Map<
        number,
        Awaited<ReturnType<typeof assignedBefore>>
      >();
      // OTSK-766: ONE store read for the whole batch, and only when an item
      // moves an assignment and the actor can be warned at all -- a person
      // is never warned, so nothing is read for one.
      const moved = batch.filter((item) => changesAssignees(item.patch ?? {}));
      if (moved.length > 0 && writeActor.kind !== "human") {
        const snapshot = await assignedBeforeBatch(
          tasks,
          moved.map((item) => item.reference),
        );
        for (const [index, item] of batch.entries())
          if (changesAssignees(item.patch ?? {}))
            before.set(index, snapshot.get(item.reference));
      }
      const edited = await dispatchTrackerTaskCommand(tasks, {
        command,
        actor: writeActor,
        items: batch,
      });
      // One entry per task, however many items of the batch changed it.
      const warnings = new Map<string, ReturnType<typeof assignedToOthers>>();
      const applied = (edited.data as { items: readonly BatchReply[] }).items;
      for (const [index, item] of applied.entries()) {
        const patch = batch[index]?.patch ?? {};
        if (item.kind !== "updated" || onlyComments(patch)) continue;
        const task = before.has(index) ? before.get(index) : item.task;
        const warning = task && assignedToOthers(task, writeActor);
        if (warning && !warnings.has(warning.taskId))
          warnings.set(warning.taskId, warning);
      }
      const notices = taskNotices([...warnings.values()]);
      return withNotices(
        output(edited, modeFor(parsed), [], notices.extras),
        notices,
      );
    }
    if (command === "edit" && rest[0]) {
      const reference = rest[0];
      const parsed = flags(rest.slice(1), REPEATABLE_EDIT_FLAGS);
      const editFlags = [
        "--status",
        "--title",
        "--priority",
        "--type",
        "--ordinal",
        "--summary",
        "--description",
        "--final-summary",
        "--clear-final-summary",
        "--append-final-summary",
        "--labels",
        "--add-label",
        "--remove-label",
        "--doc",
        "--plan",
        "--add-plan",
        "--remove-plan",
        "--notes",
        // QCLI-344: the name `task create` uses for this same field, accepted
        // here as an alias so a caller moving from create to edit on one
        // record does not meet a rejection for a capability that exists under
        // another spelling. Supplying both is refused below rather than
        // resolved silently.
        "--implementation-notes",
        "--add-note",
        "--remove-note",
        "--comments",
        "--add-comment",
        "--remove-comment",
        "--acceptance-criteria",
        "--definition-of-done",
        "--add-ac",
        "--add-dod",
        "--check-ac",
        "--uncheck-ac",
        "--remove-ac",
        "--clear-ac",
        "--check-dod",
        "--uncheck-dod",
        "--remove-dod",
        "--clear-dod",
        "--add-dependency",
        "--remove-dependency",
        "--remove-alias",
        "--parent",
        "--clear-parent",
        "--milestone",
        "--clear-milestone",
        "--add-assignee",
        "--remove-assignee",
        "--add-reference",
        "--remove-reference",
        "--add-modified-file",
        "--remove-modified-file",
        "--if-revision",
        "--actor",
        "--actor-kind",
        "--accountable-human",
      ];
      if (!parsed)
        return usageFailure(
          parsed,
          editFlags,
          "task edit received invalid arguments.",
        );
      // QCLI-283: a create-only spelling (--label/--reference and, since
      // QCLI-484, --assignee/--dependency/--modified-file) is refused with the
      // edit-side flag named, BEFORE the generic unrecognized-flag path -- and
      // it names any OTHER unrecognized flag in the same refusal (QCLI-484 AC4).
      const createSpelled = createSpellingFailure(parsed, editFlags);
      if (createSpelled) return createSpelled;
      if (!only(parsed, editFlags))
        return usageFailure(
          parsed,
          editFlags,
          "task edit received invalid arguments.",
        );
      for (const flag of [
        "--add-label",
        "--remove-label",
        "--doc",
        "--add-dependency",
        "--remove-dependency",
        "--remove-alias",
        "--add-assignee",
        "--remove-assignee",
        "--add-reference",
        "--remove-reference",
        "--add-modified-file",
        "--remove-modified-file",
        "--remove-comment",
      ] as const)
        rejectArrayLookingValue(flag, parsed.values.get(flag));
      // QCLI-344: `--implementation-notes` is an alias of `--notes`, so both
      // together are ambiguous. Refuse rather than pick one -- silently
      // preferring either would make the alias a new way to lose a write,
      // which is the failure mode DEC-5 exists to prevent on a neighbouring
      // field.
      if (
        parsed.values.has("--notes") &&
        parsed.values.has("--implementation-notes")
      )
        return failure(
          "usage",
          "Use either --notes or --implementation-notes, not both: they name the same field. Nothing was written.",
        );
      const writeActor = actor(parsed);
      if (!writeActor)
        return failure(
          "denied",
          "Tracker writes require an explicit actor declaration.",
        );
      const edit = {
        command: "edit" as const,
        reference,
        operationId: crypto.randomUUID(),
        actor: writeActor,
        ifRevision: one(parsed, "--if-revision"),
        patch: {
          status: one(parsed, "--status"),
          title: one(parsed, "--title"),
          priority: one(parsed, "--priority"),
          type: one(parsed, "--type"),
          // Same parser create uses, so the two paths cannot diverge.
          ordinal: ordinalValue(one(parsed, "--ordinal")),
          summary: one(parsed, "--summary"),
          description: one(parsed, "--description"),
          finalSummary: one(parsed, "--final-summary"),
          clearFinalSummary:
            parsed.values.has("--clear-final-summary") || undefined,
          appendFinalSummary: parsed.values.get("--append-final-summary"),
          labels: stringValue(parsed, "--labels"),
          addLabels: parsed.values.get("--add-label"),
          removeLabels: parsed.values.get("--remove-label"),
          documentation: parsed.values.get("--doc"),
          plan: stringValue(parsed, "--plan"),
          addPlan: parsed.values.get("--add-plan"),
          removePlan: parsed.values.get("--remove-plan"),
          implementationNotes:
            stringValue(parsed, "--notes") ??
            // QCLI-344: same field, the spelling `task create` uses.
            stringValue(parsed, "--implementation-notes"),
          addNotes: parsed.values.get("--add-note"),
          removeNotes: parsed.values.get("--remove-note"),
          comments: commentsValue(parsed, "--comments"),
          addComments: commentsValue(parsed, "--add-comment"),
          removeComments: parsed.values.get("--remove-comment"),
          acceptanceCriteria: checkListValue(parsed, "--acceptance-criteria"),
          definitionOfDone: checkListValue(parsed, "--definition-of-done"),
          addAcceptanceCriteria: parsed.values.get("--add-ac"),
          addDefinitionOfDone: parsed.values.get("--add-dod"),
          checkAcceptanceCriteria: indexListValue(parsed, "--check-ac"),
          uncheckAcceptanceCriteria: indexListValue(parsed, "--uncheck-ac"),
          removeAcceptanceCriteria: indexListValue(parsed, "--remove-ac"),
          clearAcceptanceCriteria: parsed.values.has("--clear-ac") || undefined,
          checkDefinitionOfDone: indexListValue(parsed, "--check-dod"),
          uncheckDefinitionOfDone: indexListValue(parsed, "--uncheck-dod"),
          removeDefinitionOfDone: indexListValue(parsed, "--remove-dod"),
          clearDefinitionOfDone: parsed.values.has("--clear-dod") || undefined,
          addDependencies: parsed.values.get("--add-dependency"),
          removeDependencies: parsed.values.get("--remove-dependency"),
          removeAliases: parsed.values.get("--remove-alias"),
          parentId: one(parsed, "--parent"),
          clearParent: parsed.values.has("--clear-parent") || undefined,
          milestoneId: one(parsed, "--milestone"),
          clearMilestone: parsed.values.has("--clear-milestone") || undefined,
          addAssignees: parsed.values.get("--add-assignee"),
          removeAssignees: parsed.values.get("--remove-assignee"),
          addReferences: parsed.values.get("--add-reference"),
          removeReferences: parsed.values.get("--remove-reference"),
          addModifiedFiles: parsed.values.get("--add-modified-file"),
          removeModifiedFiles: parsed.values.get("--remove-modified-file"),
        },
      };
      const tasks = await taskService();
      // A person is never warned, so the read that names who had the task
      // before is skipped for one (OTSK-766).
      const before =
        changesAssignees(edit.patch) && writeActor.kind !== "human"
          ? await assignedBefore(tasks, reference)
          : undefined;
      const edited = await dispatchTrackerTaskCommand(tasks, edit);
      const notices = taskNotices(
        onlyComments(edit.patch)
          ? []
          : [
              assignedToOthers(
                changesAssignees(edit.patch)
                  ? (before ?? { id: reference })
                  : (edited.data as { id: string; assignees?: string[] }),
                writeActor,
              ),
            ],
      );
      return withNotices(
        output(edited, modeFor(parsed), [], notices.extras),
        notices,
      );
    }
    return failure("usage", `Unknown or missing ${COMMAND_NAME} command.`);
  } catch (error) {
    if (error instanceof FlagUsageError) return failure("usage", error.message);
    // OTSK-742: a strict read, a write's or another's, met broken records.
    if (error instanceof RecordUnreadableError) {
      const refusal = unreadableRefusal(error.records, {
        allowed: await state.allowedValues?.(),
        done: error.done,
        journal: error.journal,
      });
      return failure("validation", refusal.message, {
        hint: refusal.hint,
        input: refusal.input,
      });
    }
    // OTSK-740: a write on a record of a newer version.
    if (error instanceof RecordNewerError)
      return failure("drift", newerRecordMessage(error.records, error.done), {
        input: { reason: "record_newer", records: error.records },
        hint: newerRecordHint(error.records),
      });
    // OTSK-741: the project asks for a newer version. Nothing was written.
    if (error instanceof MinimumVersionError)
      return failure("drift", minimumVersionMessage(error.problem), {
        input: minimumVersionInput(error.problem),
        hint: minimumVersionHint(error.problem),
      });
    if (error instanceof LegacyWriteRefusal)
      return failure("drift", error.message, error.details);
    // OTSK-739: an undo that failed must never read as "nothing was changed".
    if (error instanceof RestoreFailedError)
      return failure("drift", error.message, {
        input: { reason: "restore_failed", files: error.files },
        hint: "Compare the named files with Git and repair them, then retry.",
      });
    const message =
      error instanceof Error
        ? error.message
        : "Quest encountered an unexpected error.";
    const code =
      error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    const kind =
      error && typeof error === "object" && "kind" in error
        ? (error as { kind?: unknown }).kind
        : undefined;
    if (code === "EACCES" || code === "EPERM")
      return failure(
        "denied",
        `Quest cannot access required storage: ${message}`,
        {
          hint: "Check the task-store filesystem permissions and retry.",
        },
      );
    if (error instanceof WorkspaceError && error.code === "not_git_worktree")
      return failure(
        "validation",
        "No Git repository was found here. Run `git init` to create one, then re-run `opum-tasks init` (or `opum tasks init`, or `quest init`).",
        {
          hint: "Quest requires an existing Git worktree; it does not create one for you.",
        },
      );
    if (error instanceof WorkspaceError && error.code === "already_initialized")
      return failure("validation", error.message, {
        hint: `To change name or task-id-prefix on an existing workspace, use \`${COMMAND_NAME} init --reconfigure\` -- do not delete .opum/tasks/ and re-run init, which discards every task record it is not tracked in git.`,
      });
    if (error instanceof WorkspaceError && error.code === "stray_content")
      return failure("validation", error.message, {
        hint: `Use \`${COMMAND_NAME} init --reconfigure\` to adopt this directory's existing task records under a new configuration, or remove .opum/tasks/ yourself if you are certain you want to discard them.`,
      });
    // Carries the itemized collision/unpreservable-record report; the
    // generic `kind === "conflict"` fallback below would keep only the
    // summary message and drop the list the operator needs to act on it.
    if (error instanceof BacklogMigrationRefusedError)
      return failure("conflict", error.message, { input: error.details });
    // QCLI-322: the default-mode alias-collision refusal. Same rationale --
    // the generic conflict fallback would keep the message and drop the
    // structured cause/preservation verdict a programmatic caller branches
    // on. The message keeps the QCLI-256 remedy paragraph byte for byte; its
    // first sentence gains an occupant clause on a destination claim.
    if (error instanceof BacklogAliasCollisionError)
      return failure("conflict", error.message, { input: error.details });
    // QCLI-261: same rationale as BacklogMigrationRefusedError above -- the
    // generic `kind === "conflict"` fallback would keep only the bare message
    // ("task_lifecycle_duplicate_identity") and drop the id and paths a
    // caller who did not cause the corruption needs to find and fix it.
    if (error instanceof RecordDuplicateIdentityError)
      return failure("conflict", error.message, {
        input: { duplicates: error.duplicates },
        // This mapping catch sits outside the `try` that declares the cached
        // `git` and `resolvedRoot` (both are try-scoped), so the shape
        // detection derives its own port and root. Both are cheap, and this
        // runs only on the already-failing path (QCLI-429).
        hint:
          DUPLICATE_IDENTITY_HINT +
          (await duplicateIdentityShapeSentence(
            createGitPort(),
            await taskStoreRoot(),
            error.duplicates,
          )),
      });
    // QCLI-297. `validation` on exit 6, matching check_index_out_of_range
    // below rather than `usage` on exit 2: whether a removal matches depends
    // on the record's current state, not on the flag combination -- the same
    // command line succeeds against a record that holds the value. The error
    // composes its own message (record id plus the delimited unmatched value)
    // rather than being mapped from a bare code here, because both halves are
    // per-call facts a fixed sentence cannot carry.
    // QCLI-331: a survivor that names no task is a not-found about the
    // SURVIVOR, not the task being closed -- the input says which.
    if (error instanceof SurvivorNotFoundError)
      return failure(
        "not_found",
        `task close --survivor ${JSON.stringify(error.survivor)} names no task in any location (active, completed, or archived). Nothing was written.`,
        {
          input: { survivor: error.survivor },
          hint: `Pass the id of the task that carries the work forward; \`${COMMAND_NAME} search\` or \`${COMMAND_NAME} task list --include-archived\` finds it.`,
        },
      );
    // OTSK-738: promoting a draft that holds a field only tasks know is
    // refused before anything is written; the draft file stays as it is.
    if (error instanceof DraftPromotionFieldError)
      return failure("validation", error.message, {
        input: { field: error.field },
        hint: "Remove the field from the draft file, then retry.",
      });
    // QCLI-330: exit 6 like any other value the record's own rules refuse,
    // with the allowed set in `input` so a caller can correct the value
    // without a second round trip to `quest manifest`.
    if (error instanceof VocabularyValueError)
      return failure(
        "validation",
        `--${error.field} ${JSON.stringify(error.value)} is not in this workspace's configured ${error.field} set. Nothing was written.`,
        {
          input: {
            field: error.field,
            value: error.value,
            allowed: error.allowed,
          },
          hint: `Use one of: ${error.allowed.join(", ")}. A value differing only in case is accepted and stored in the configured spelling. The set is the [tasks] table in workspace.toml; \`${COMMAND_NAME} manifest --json\` reports it as data.taskVocabulary.`,
        },
      );
    if (error instanceof RemovalValueNotFoundError)
      return failure("validation", error.message, {
        input: {
          record: error.recordId,
          flag: error.flag,
          unmatched: error.values,
        },
        hint: "Removal matches the stored value EXACTLY, including leading and trailing whitespace -- the message shows the value JSON-delimited so an invisible difference is visible. Read the record and copy the value, or, for checklist items, address the position instead with the 1-based --remove-ac/--remove-dod. These flags take one raw value per occurrence; repeat the flag for several.",
      });
    // Decidable from argv alone, so they belong with the other flag-combination
    // usage errors rather than the post-read validation failures. The fold
    // still owns the rule, so `task edit-batch` reports it per item.
    if (message === "check_index_out_of_range")
      return failure(
        "validation",
        "A checklist position does not exist on this task.",
        {
          hint: "Positions are 1-based. Read the task and count from 1, or use --clear-ac/--clear-dod to empty the list.",
        },
      );
    if (message === "final_summary_operation_conflict")
      return failure(
        "usage",
        "--clear-final-summary cannot be combined with a final summary value.",
        {
          hint: "Use --clear-final-summary on its own, or --final-summary/--append-final-summary without it.",
        },
      );
    if (message === "check_operation_conflict")
      return failure(
        "usage",
        "Checklist replacement cannot be combined with --check-*/--uncheck-*/--remove-*, and --clear-ac/--clear-dod cannot be combined with any other edit to the same checklist.",
        {
          hint: "Use --clear-ac with no other acceptance-criteria edit, or --clear-dod with no other definition-of-done edit. Keep --acceptance-criteria/--definition-of-done in a separate edit from --check-ac/--uncheck-ac/--remove-ac (and the --*-dod equivalents). --add-ac/--add-dod may accompany a replacement or index operations.",
        },
      );
    // QCLI-313 / DEC-5. `validation` on exit 6, NOT `usage` on exit 2 like the
    // two conflicts above: those are decided by the flag combination alone,
    // while this one depends on the record's current state -- the identical
    // command line is fine against a list with nothing ticked. A caller can
    // therefore tell "I combined flags wrongly" from "the record has state my
    // replacement would destroy" by exit code, without parsing prose. Follows
    // DEC-2, where a mismatch against current state stayed validation.
    if (message === "check_replacement_clears_checked")
      return failure(
        "validation",
        "This checklist replacement would clear a box that is currently checked.",
        {
          hint: 'Replace with the object form, which carries checked state: --acceptance-criteria \'[{"index":0,"text":"...","checked":true}]\' (--definition-of-done takes the same shape). To reset a box deliberately, pass that form with "checked": false. To edit one entry without restating the list, use --check-ac/--uncheck-ac/--remove-ac with its 1-based position.',
        },
      );
    if (message === "check_index_conflict")
      return failure(
        "usage",
        "One checklist position was given contradictory operations.",
        {
          hint: "Address each position once: do not check and uncheck it, or remove and check it, in the same edit.",
        },
      );
    // QCLI-277/QCLI-425: the exit-5 conflict shape. A guarded-precondition
    // failure -- `--if-revision` sent a value that does not match the
    // record's current revision -- is a conflict the guard ESTABLISHED by
    // comparing the two, so it names that mismatch rather than asserting the
    // record moved under the caller, and it echoes the sent value as
    // `input.sentRevision` beside `input.actualRevision` so the comparison
    // needs no reconstruction of argv. Every other conflict reaching here is
    // a write race, keeps the concurrent-change wording, and (QCLI-277)
    // carries `input.actualRevision` when the losing write reported one.
    // QCLI-495 round 1, finding 6: the allocation lock timing out is
    // contention, so it is a conflict (exit 5) like the `.write.lock` timeout,
    // and the hint names the one thing that unwedges it. It reports the LOCK's
    // age -- never how long this call waited, which is in the error message,
    // and nothing here measures how long the lock was held.
    //
    // QCLI-522: the hint (built in the application layer, where it is
    // testable without a ten-second spawn) also reports `alloc.lock.break` and
    // its holder, because a live break holder -- or an unreadable one whose
    // holder cannot be determined -- makes removing the lock unsafe. The
    // wording never offers to clear it: a named error showing the exact file
    // is the ruling, never auto-clearing.
    if (error instanceof IdAllocationLockTimeoutError)
      return failure("conflict", error.message, {
        hint: allocationLockTimeoutHint(error),
        input: {
          lockPath: error.lockPath,
          breakPath: error.breakPath,
          breakFilePresent: error.breakFilePresent,
          ...(error.holderPid !== null ? { holderPid: error.holderPid } : {}),
          ...(error.breakHolderPid !== null
            ? { breakHolderPid: error.breakHolderPid }
            : {}),
          ...(error.lockAgeMilliseconds !== null
            ? { lockStampedMillisecondsAgo: error.lockAgeMilliseconds }
            : {}),
          ...(error.breakFileAgeMilliseconds !== null
            ? {
                // QCLI-528: named for what it measures, not for the field it
                // usually comes from -- a zero-byte break file has no stamp,
                // so this age is its mtime.
                breakFileAgeMilliseconds: error.breakFileAgeMilliseconds,
              }
            : {}),
        },
      });
    // OTSK-714: a busy `.write.lock` is contention, not a stale record: the
    // typed error says nothing was changed and names the lock folder and its
    // mtime. A real revision conflict never reaches here and keeps the
    // TrackerWriteConflictError wording and JSON below.
    if (error instanceof WriteLockHeldError)
      return failure("conflict", error.message, {
        hint: writeLockHeldHint(error),
        input: {
          reason: "write_lock_held",
          lockPath: error.lockPath,
          ...(error.lockSince !== null ? { lockSince: error.lockSince } : {}),
        },
      });
    // QCLI-495 round 1, finding 5: an empty worktree list is a failed read, and
    // the CLI's existing code for "a read came back empty or incomplete" is
    // `drift` (exit 6), the one `task list --across-refs` uses for the same
    // reason. Nothing was written.
    if (error instanceof IdAllocationWorktreeReadError)
      return failure("drift", error.message, {
        hint: "Nothing was written. Run `git worktree list` in this repository: if it answers, retry; if it fails, fix that first.",
      });
    if (error instanceof QuestionRevisionError)
      return failure(
        "conflict",
        "The revision sent as --if-revision does not match the question's current revision; the operation was not applied. Nothing was written.",
        {
          hint: `Re-read the question with \`${COMMAND_NAME} question view <id> --json\` and retry with its current revision; the value sent is echoed as input.sentRevision beside input.actualRevision.`,
          input: {
            sentRevision: error.sentRevision,
            actualRevision: error.actualRevision,
          },
        },
      );
    if (error instanceof TrackerWriteConflictError) {
      const typed = resolveOutputModes(consumeLegacyMarker(input).argv);
      const reread = typed.arguments[0] === "draft" ? "draft" : "task";
      return error.sentRevision !== undefined
        ? failure(
            "conflict",
            "The revision sent as --if-revision does not match the record's current revision; the operation was not applied. Nothing was written.",
            {
              hint: `Re-read the record with \`${COMMAND_NAME} ${reread} view <id> --json\` and retry with its current revision; the value sent is echoed as input.sentRevision beside input.actualRevision.`,
              input: {
                sentRevision: error.sentRevision,
                ...(error.actualRevision !== undefined
                  ? { actualRevision: error.actualRevision }
                  : {}),
              },
            },
          )
        : failure(
            "conflict",
            "Task state changed concurrently; the operation was not applied.",
            {
              hint: "Read the latest task state and retry the operation.",
              ...(error.actualRevision !== undefined
                ? { input: { actualRevision: error.actualRevision } }
                : {}),
            },
          );
    }
    // OTSK-691: a dependency cycle is validation (exit 6), and the domain
    // attaches the cycle's exact task ids and the deterministic edge removal
    // that breaks it.
    if (message === "dependency_cycle") {
      const details = graphRefusalDetails(error);
      if (details?.code === "dependency_cycle")
        return failure("validation", message, dependencyCycleFailure(details));
    }
    // OTSK-691 (DEC-317 (a54)): on dependency_target_ambiguous ONLY, re-read
    // the committed store. A committed duplicate ALIAS is settled corruption,
    // so it is exit 6 validation naming both tasks' stored spellings and the
    // --remove-alias repair; anything else (a transient race, a mid-move
    // duplicate-identity pair, or a proposed create colliding with a live
    // alias) keeps today's retryable exit-5 conflict byte-for-byte.
    // tracker_write_conflict and task_already_exists below are unchanged.
    if (message === "dependency_target_ambiguous") {
      const duplicate = await committedDuplicateClaim();
      if (duplicate?.kind === "alias")
        return failure(
          "validation",
          message,
          dependencyTargetAmbiguousFailure(duplicate),
        );
      return failure("conflict", GRAPH_RETRY_MESSAGE, {
        hint: GRAPH_RETRY_HINT,
      });
    }
    if (
      message === "tracker_write_conflict" ||
      // An auto-allocated id (nextTaskId) racing another writer for the same
      // id surfaces here as task_already_exists (QCLI-223): create() now
      // validates against every location, including one a concurrent
      // sibling just committed to. Retrying recomputes a fresh id and
      // succeeds, so it keeps the retry hint.
      message === "task_already_exists"
    )
      return failure("conflict", GRAPH_RETRY_MESSAGE, {
        hint: GRAPH_RETRY_HINT,
      });
    // QCLI-163: task create's dependency/parent validation runs synchronously
    // at creation, and forward references (naming a not-yet-created task) are
    // deliberately fail-closed (QCLI-62) rather than deferred -- this only
    // adds a next step to that stop, it does not relax the validation.
    // OTSK-691: the domain now names the holder, field and missing target, and
    // distinguishes a proposed forward reference from a stored dangling edge,
    // whose one repair command is --remove-dependency / --clear-parent.
    if (message === "dependency_target_not_found") {
      const details = graphRefusalDetails(error);
      if (details?.code === "dependency_target_not_found")
        return failure(
          "validation",
          message,
          dependencyTargetNotFoundFailure(details),
        );
      return failure("validation", message, { hint: FORWARD_REFERENCE_HINT });
    }
    // QCLI-520 round 1 (MINOR 3): the approved plan's ids moved between this
    // run's peek and its reservation. That is contention, not bad input --
    // nothing was written and a fresh preview resolves it -- so it exits as a
    // conflict (5) with the re-preview step named, exactly as the allocation
    // lock timeout above does.
    if (message.startsWith("migration_id_block_moved"))
      return failure("conflict", message, {
        hint: `Nothing was written. Re-run \`${COMMAND_NAME} migration backlog preview\` and apply the digest it prints.`,
      });
    // QCLI-526 (QCLI-520 round-2 N3): this is the refusal an operator meets
    // most often -- the approved digest was recomputed from a source that has
    // moved, or an allocation changed the ids -- and the remedy is the same
    // re-preview the conflict above names. Its exit code deliberately stays
    // validation (6): unlike id_block_moved, the input is not known to be
    // retryable without a fresh preview (DEC-2).
    if (message === "migration_approval_digest_mismatch")
      return failure("validation", message, {
        hint: `Nothing was written. Re-run \`${COMMAND_NAME} migration backlog preview\` and apply the digest it prints -- a source or allocation change since the earlier preview is what makes the approved digest differ.`,
      });
    if (kind === "conflict") return failure("conflict", message);
    if (startFolderGone()) return failure("validation", FOLDER_GONE);
    if (message === "task_not_found") return failure("not_found", message);
    if (
      [
        "task_not_found",
        "draft_not_found",
        "milestone_not_found",
        "decision_not_found",
        // QCLI-445: a `question` record lives one-per-file like a draft, so an
        // unknown id is the same not-found outcome those reads report.
        "question_not_found",
        // QCLI-257: MigrationBacklogService.status() throws this plain Error
        // for an unknown or never-previewed digest; rollback() calls status()
        // internally and inherits the identical message on the identical
        // path, so this one entry covers both. apply()'s own not-yet-approved
        // case is the differently-shaped migration_approval_digest_mismatch
        // (a freshly recomputed preview digest disagreeing with the caller's)
        // and deliberately stays validation -- see DEC-2.
        "migration_not_found",
      ].includes(message)
    )
      return failure("not_found", message);
    return failure("validation", message);
  }
}

if (import.meta.main) {
  quietBrokenPipe(process.stdout);
  quietBrokenPipe(process.stderr);
  armLifeline();
  const result = await runQuest(
    process.argv.slice(2),
    Boolean(process.stdout.isTTY),
  );
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  // A pipe that broke while the command ran has already set 1.
  process.exitCode ||= result.exitCode;
}

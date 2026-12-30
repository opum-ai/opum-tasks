import { join } from "node:path";
import {
  CliAgentPluginPort,
  DisabledAgentPluginPort,
} from "../adapters/agents/cli-agent-plugins.ts";
import { LocalAgentInstructionPort } from "../adapters/agents/local-agent-instructions.ts";
import { readModuleEnv } from "../adapters/env.ts";
import { BacklogImporter } from "../adapters/migration/backlog/importer.ts";
import { LocalPlanningRepository } from "../adapters/planning/local-planning-repository.ts";
import { LocalQuestionRepository } from "../adapters/questions/local-question-repository.ts";
import {
  hasDataDirectory,
  resolveDataDirectory,
} from "../adapters/workspaces/data-directory.ts";
import { LocalWorkspacePort } from "../adapters/workspaces/local-workspaces.ts";
import { activeDataDirectory } from "../application/workspaces/workspaces.ts";
import type { RecordSink } from "../application/record-report.ts";
import {
  type BacklogIdAllocation,
  BacklogImportService,
} from "../application/migration/backlog-public.ts";
import { PlanningService } from "../application/planning/planning.ts";
import { QuestionService } from "../application/questions/questions.ts";
import {
  type AskAndBlockRequest,
  askAndBlock,
} from "../application/work/ask-and-block.ts";
import { LocalTaskRepository } from "../application/tasks/local-task-repository.ts";
import {
  defaultTaskLifecyclePolicy,
  TaskService,
  type TaskVocabularyContext,
} from "../application/tasks/tasks.ts";

/** The sole CLI composition root permitted to construct concrete adapters. */
export function createAgentInstructionPort(root: string) {
  return new LocalAgentInstructionPort(root);
}

/** QCLI-378: overrides the plugin list deadline, in milliseconds, so a test
 * can prove the deadline bounds the process exit without waiting out the 15s
 * default. Unset, non-numeric or non-positive keeps the default. Matches
 * lore-cli's LORE_AGENT_PLUGINS_TIMEOUT_MS. DEC-317 Q5: read through the
 * shared env resolver, so the OPUM_TASKS_* primary wins over its QUEST_* twin
 * and a legacy-only run prints the deprecation notice. */
function pluginTimeoutMs(suffix: string): number | undefined {
  const value = Number(readModuleEnv(suffix));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** QCLI-371: reads and updates the opum-tasks marketplace plugin through
 * each agent runtime's own CLI, unless OPUM_TASKS_AGENT_PLUGINS=off.
 * OPUM_TASKS_AGENT_PLUGINS_UPDATE_TIMEOUT_MS overrides the UPDATE deadline,
 * per step, separately from the list's (QCLI-384, lore-cli's
 * LORE_AGENT_PLUGINS_UPDATE_TIMEOUT_MS): the listing budget is seconds and
 * the update budget minutes, and one knob for both would either starve the
 * Codex upgrade or let a hung listing hold init for ten minutes. */
export function createAgentPluginPort(root: string) {
  const listTimeoutMs = pluginTimeoutMs("AGENT_PLUGINS_TIMEOUT_MS");
  const updateTimeoutMs = pluginTimeoutMs("AGENT_PLUGINS_UPDATE_TIMEOUT_MS");
  return readModuleEnv("AGENT_PLUGINS") === "off"
    ? new DisabledAgentPluginPort()
    : new CliAgentPluginPort(root, {
        ...(listTimeoutMs !== undefined ? { listTimeoutMs } : {}),
        ...(updateTimeoutMs !== undefined ? { updateTimeoutMs } : {}),
      });
}

/** DEC-317 Q5: the raw task store named by OPUM_TASKS_TASK_STORE (or its
 * honoured QUEST_TASK_STORE twin). This is the CLI layer's one way to read the
 * override: composition is the sole module permitted to import adapters, so
 * main.ts reaches the shared env resolver through here. */
export function taskStoreOverride(): string | undefined {
  return readModuleEnv("TASK_STORE");
}

/** OTSK-742: a `partial` sink is passed for a read command only. Without one,
 * every read is strict. */
export function createPlanningService(
  root: string,
  partial?: RecordSink,
): Promise<PlanningService> {
  return resolveActiveDataDirectory(root).then(
    (directory) =>
      new PlanningService(
        new LocalPlanningRepository(root, directory, partial),
      ),
  );
}

/** QCLI-445: the operator-question record store, one file per question. */
export async function createQuestionService(
  root: string,
  partial?: RecordSink,
): Promise<QuestionService> {
  const directory = await resolveActiveDataDirectory(root);
  return new QuestionService(
    new LocalQuestionRepository(root, directory, partial),
  );
}

/** OTSK-764: `question ask --blocks`, over the task and question stores. */
export async function createAskAndBlock(
  root: string,
): Promise<(request: AskAndBlockRequest) => ReturnType<typeof askAndBlock>> {
  const directory = await resolveActiveDataDirectory(root);
  const stores = {
    directory: join(root, directory),
    tasks: new LocalTaskRepository(join(root, directory, "tasks")),
    questions: new LocalQuestionRepository(root, directory),
  };
  return (request) => askAndBlock(stores, request);
}

export function createWorkspacePort() {
  return new LocalWorkspacePort();
}

/**
 * QCLI-520: `allocation` wires the migration's minted ids through the SHARED
 * allocator (QCLI-495's lock, ledger and worktree scan). `preview` and `apply`
 * REFUSE by name without it (round 1, MINOR 5); a caller with no Git
 * repository behind its store passes an allocation whose `commonDirectory()`
 * resolves null, which the allocator degrades correctly. Omitted is therefore
 * only for `status`/`rollback`, which mint no id.
 */
export async function createBacklogImportService(
  root: string,
  source: string,
  backlogDirectory?: string,
  taskIdPrefix?: string,
  allocation?: BacklogIdAllocation,
  taskIdPrefixProblem?: string,
) {
  const directory = await resolveActiveDataDirectory(root);
  return new BacklogImportService(
    root,
    new BacklogImporter(source, { backlogDirectory }),
    new LocalTaskRepository(
      join(root, directory, "tasks"),
      new LocalPlanningRepository(root, directory),
    ),
    new LocalPlanningRepository(root, directory),
    taskIdPrefix,
    allocation,
    directory,
    taskIdPrefixProblem,
  );
}

import { GitSnapshotEvidence } from "../adapters/claims/local-claim-evidence.ts";
import { LocalGitPort } from "../adapters/git/local-git.ts";
import { GhRefDiscovery } from "../adapters/refs/gh-ref-discovery.ts";
import { ContinuityCheckService } from "../application/checks/continuity.ts";
import {
  OpumAgentWorkflowBindingService,
  type TaskBindingReadModel,
} from "../application/claims/opum-agent-workflow.ts";
import { AcrossRefsViewService } from "../application/refs/across-refs.ts";
import type { AcrossRefsCachePort } from "../application/refs/across-refs-cache.ts";
import {
  AcrossRefsLockedService,
  type AcrossRefsLockedOptions,
  type AcrossRefsView,
} from "../application/refs/across-refs-locked.ts";
import type { AcrossRefsResultsPort } from "../application/refs/across-refs-results.ts";
import { DraftService } from "../application/tasks/drafts.ts";

/** Inferred rather than annotated with the `ports/git.ts` interface type:
 * `cli` may depend on `application`, never on `ports` directly (see
 * scripts/check-layers.mjs); only this file's construction of the concrete
 * adapter is exempted. */
export function createGitPort() {
  return new LocalGitPort();
}

/** Read model for the public opum-agent-workflow/v1 binding surface. */
export async function createTaskBindingModel(
  root: string,
): Promise<TaskBindingReadModel> {
  const git = new LocalGitPort();
  // One immutable revision snapshot backs every evidence read. A freshly
  // initialized workspace may have no commits yet; all evidence reads then
  // resolve to absent.
  let revision: string;
  try {
    revision = await git.readRevision(root, "HEAD");
  } catch {
    const workspace2 = await createWorkspacePort().inspect(root);
    return {
      subject: async () => null,
      claimEvents: async () => [],
      actors: async () => [],
      relationship: async () => null,
      repositoryId: async () => workspace2.commonDirectory,
    };
  }
  const snapshot = new GitSnapshotEvidence(git, root, revision);
  const workspace = await createWorkspacePort().inspect(root);
  return {
    subject: (reference) => snapshot.task(reference),
    claimEvents: (taskId) => snapshot.events(taskId),
    actors: () => snapshot.actors(),
    relationship: (id) => snapshot.relationship(id),
    relationshipForTask: (taskId) => snapshot.relationshipForTask(taskId),
    repositoryId: async () => workspace.commonDirectory,
  };
}

/** OTSK-600: the data-directory probe, reached through the composition root. */
export { hasDataDirectory, resolveDataDirectory };

/** OTSK-601: the directory every writer and reader uses, resolved once per
 * construction. The CLI layer may not import the domain, so the decision is
 * taken here from the adapter's classification. */
export async function resolveActiveDataDirectory(
  root: string,
): Promise<string> {
  return activeDataDirectory(await resolveDataDirectory(root));
}

export function createTaskBindingService(model: TaskBindingReadModel) {
  return new OpumAgentWorkflowBindingService(model);
}

/** Sole composition root for the CLI task service with milestone closure capability. */
export async function createTaskService(
  root: string,
  /** QCLI-330: the workspace's `[tasks]` table, plus any problem reading it. */
  context: TaskVocabularyContext = { vocabulary: {} },
  /** OTSK-742: see {@link createPlanningService}. */
  partial?: RecordSink,
): Promise<TaskService> {
  const directory = await resolveActiveDataDirectory(root);
  const planning = new LocalPlanningRepository(root, directory);
  const repository = new LocalTaskRepository(
    join(root, directory, "tasks"),
    planning,
    partial,
  );
  return new TaskService(
    repository,
    defaultTaskLifecyclePolicy,
    undefined,
    planning,
    // Real typed batch capability port (QCLI-122 blocker #4): no casting.
    repository,
    undefined,
    context.vocabulary,
    context.problem,
    // QCLI-448: readiness derives question-named blockers from this store.
    new LocalQuestionRepository(root, directory, partial),
    // OTSK-601: the record paths this service declares follow the same
    // directory the repositories above write to.
    directory,
  );
}

/** OTSK-760: `draft edit` and `draft restore`. */
export async function createDraftService(root: string): Promise<DraftService> {
  const directory = await resolveActiveDataDirectory(root);
  return new DraftService(
    new LocalTaskRepository(
      join(root, directory, "tasks"),
      new LocalPlanningRepository(root, directory),
    ),
    directory,
  );
}

/** QCLI-415: `quest check --continuity` reads a historical record set through
 * the git port and resolves it against the live store through the task
 * service's own all-locations listing, so the check compares exactly the
 * population every other command resolves references against. */
export function createContinuityCheckService(
  root: string,
  tasks: TaskService,
): ContinuityCheckService {
  return new ContinuityCheckService(new LocalGitPort(), tasks, root);
}

/**
 * QCLI-568 Q568-INT (A): the ONE canonical spelling of a clone's common git
 * directory.
 *
 * Two call sites need it, and they spell it differently today:
 *
 *  - the `--across-refs` LOCK resolves it through the workspace port's
 *    `inspect(...).commonDirectory`, which is OS-NATIVE realpath'd
 *    (`src/adapters/workspaces/local-workspaces.ts`, R9/N1). This is the
 *    CANONICAL form and must not be weakened;
 *  - Part B's read CACHE resolves it through `LocalGitPort.commonDirectory`,
 *    which is a plain `resolve` with NO realpath -- a second spelling of the
 *    same directory (on Windows, an 8.3 short name vs the long name).
 *
 * One spelling is what makes every worktree of a clone share one lock AND one
 * cache. Both call sites MUST route through here; the native realpath is the
 * form returned.
 *
 * PART B MUST SWITCH EXACTLY ONE LINE. In `AcrossRefsViewService.resolveCache`
 * (`src/application/refs/across-refs.ts`, the `#763` read-cache, landed as
 * 518acf58), the call
 *
 *     resolved = AcrossRefsCache.underCommonDirectory(
 *       await this.git.commonDirectory(repositoryPath),
 *     );
 *
 * must become this resolver fed the same `repositoryPath`, i.e.
 * `await resolveCanonicalCommonDir(repositoryPath, workspace)` with a
 * `LocalWorkspacePort`. Nothing else in `#763` changes.
 */
export async function resolveCanonicalCommonDir(
  repositoryPath: string,
  workspace: ReturnType<typeof createWorkspacePort>,
): Promise<string> {
  return (await workspace.inspect(repositoryPath)).commonDirectory;
}

/** QCLI-417: the read-only across-refs view. The forge seam is the real `gh`
 * shell-out here; the tests that cannot use a forge inject their own
 * RefDiscoveryPort into AcrossRefsViewService directly.
 *
 * QCLI-568: the view is wrapped in the advisory common-directory lock so two
 * runs from different worktrees of one clone serialise. The lock's common
 * directory comes from {@link resolveCanonicalCommonDir}, i.e. the workspace
 * port's native-realpath'd `inspect(...).commonDirectory` (F9) -- passing the
 * raw relative value would create a stray `<wrong-root>/quest` in the main
 * worktree.
 *
 * QCLI-568 Q568-INT B item 2: the SAME resolver feeds the view's read cache, so
 * the lock, the cache and the whole-result records are one spelling of one
 * directory. (Before this, the cache used `LocalGitPort.commonDirectory`'s
 * plain `resolve`, a second spelling of the same place.)
 *
 * R4: `onNote` receives the one-line notes the invocation reports on stderr:
 * the unlocked-path note of DEC-282 (a8), (QCLI-563 / DEC-282 (a11)) the single
 * note a read-cache FAILURE reports, and (Q568-INT B) a failure to record a
 * whole result plus the notes a replayed record carries. The CLI passes a
 * collector so the lines travel on `InvocationResult.stderr` on the ORDINARY
 * path. LIMIT: on a THROWN view the CLI writes the collected notes to the REAL
 * `process.stderr` ahead of the error envelope (`src/cli/main.ts`,
 * `acrossRefsListing`) because that envelope is built outside this call -- so
 * an in-process `runQuest` caller sees those notes on the stream, NOT in
 * `result.stderr`. Omitting `onNote` falls back to the lock wrapper's own
 * default sink, and a failed cache stays silent.
 *
 * QCLI-568 Q568-INT B item 3: notes are guarded PER SOURCE. The lock may report
 * one broken-mechanism or expiry line; the cache may report one failure; the
 * result-record store may report one more; and the cache's line is SUPPRESSED
 * only when the lock failed for the SAME CAUSE (a broken common directory
 * breaks both, and one cause deserves one line).
 * A lock EXPIRY is a different cause, so an expiry followed by an unrelated
 * cache failure reports BOTH lines.
 */
export interface CreateAcrossRefsServiceOptions {
  /** Test seam: lock options minus the sinks this composition root owns. */
  readonly lock?: Omit<
    AcrossRefsLockedOptions,
    "writeNote" | "onRecordFailure" | "onReplayNote"
  >;
  /** Test seam: replace the whole-result store (e.g. an in-memory IO). `null`
   *  disables recording and replay for the run. */
  readonly results?: AcrossRefsResultsPort | null;
  /** Test seam: an injected read cache. */
  readonly cache?: AcrossRefsCachePort;
}

export function createAcrossRefsService(
  onNote?: (line: string) => void,
  options: CreateAcrossRefsServiceOptions = {},
): AcrossRefsView {
  const git = new LocalGitPort();
  const workspace = createWorkspacePort();
  const canonicalDirectory = (repositoryPath: string) =>
    resolveCanonicalCommonDir(repositoryPath, workspace);

  // One guard PER SOURCE (item 3): the lock, the read cache and the
  // result-record store each get their own, so none drops a different cause
  // reported by another (a cache EACCES and a result store ENOTDIR are two
  // facts, Opus round 2 on #777).
  let lockNoted = false;
  let cacheNoted = false;
  let recordNoted = false;
  // Set once the lock wrapper exists, and read only while a view is running.
  let locked: AcrossRefsLockedService | undefined;
  const lockSink =
    onNote === undefined
      ? undefined
      : (line: string) => {
          if (lockNoted) return;
          lockNoted = true;
          onNote(line);
        };
  const cacheSink =
    onNote === undefined
      ? undefined
      : (line: string) => {
          if (cacheNoted) return;
          cacheNoted = true;
          onNote(line);
        };
  const recordSink =
    onNote === undefined
      ? undefined
      : (line: string) => {
          if (recordNoted) return;
          recordNoted = true;
          onNote(line);
        };
  // Suppress a cache note only for the lock's own broken-mechanism CAUSE. An
  // expiry leaves `lastLockErrorSignature` null, so it never suppresses.
  const suppressCacheNote = (signature: string): boolean => {
    const lockSignature = locked?.lastLockErrorSignature;
    return lockSignature !== null && lockSignature === signature;
  };
  const view = new AcrossRefsViewService(
    git,
    new GhRefDiscovery(git),
    undefined,
    undefined,
    options.cache,
    cacheSink,
    canonicalDirectory,
    suppressCacheNote,
  );
  locked = new AcrossRefsLockedService(view, canonicalDirectory, {
    ...(options.lock ?? {}),
    ...(lockSink === undefined ? {} : { writeNote: lockSink }),
    ...(cacheSink === undefined
      ? {}
      : { onRecordFailure: recordSink, onReplayNote: cacheSink }),
    ...(options.results === undefined
      ? {}
      : { resultsFor: () => options.results ?? null }),
  });
  return locked;
}

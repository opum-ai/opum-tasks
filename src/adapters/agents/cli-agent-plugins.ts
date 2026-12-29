import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import {
  printable,
  questPluginUpdateSteps,
} from "../../domain/agent-plugins.ts";
import type {
  AgentPluginListing,
  AgentPluginOverride,
  AgentPluginPort,
  AgentPluginUpdateOutcome,
  AgentRuntime,
  ListedAgentPlugin,
} from "../../ports/agent-plugins.ts";
import { cleanAddresses } from "../../domain/clean-addresses.ts";
import { planStart, startRefusal } from "../../ports/process/start-program.ts";

/** Listing is a local read (measured 0.14s claude, 0.44s codex); a hung
 * runtime must not hang init or --check. */
const defaultListTimeoutMs = 15_000;
/** Updating fetches the marketplace; `codex plugin marketplace upgrade` was
 * measured at over two minutes on a git fetch. */
const defaultUpdateTimeoutMs = 600_000;

/** A listing is a few kilobytes; anything past this is not a listing or an
 * update log, and is not held in memory (QCLI-380, matching lore-cli). */
export const maxPluginOutputBytes = 1024 * 1024;

class OutputTooLarge extends Error {}

/** Reads a stream to text, throwing OutputTooLarge once it passes
 * maxPluginOutputBytes. */
async function readCapped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxPluginOutputBytes) throw new OutputTooLarge();
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

type RunResult =
  | {
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly failure: string };

/**
 * Runs one runtime command with a HARD deadline that bounds when THIS PROCESS
 * exits, not only when the promise settles. Bun's own `timeout` sends a single
 * SIGTERM and then still waits for the output pipes, which a grandchild can
 * hold open (the codex Node launcher forwards TERM to its native binary and
 * waits for it) (QCLI-371 review). On the deadline, or once output passes
 * the cap, stop() does two things, each measured to matter on its own
 * (QCLI-378, matching lore-cli dc09ca98):
 *
 * - it SIGKILLs the child's whole process group. On POSIX the child is spawned
 *   detached, which makes it a group leader, so a grandchild holding the pipes
 *   is reaped too. Windows has no process groups in this sense, so there only
 *   the child is killed;
 * - it cancels both pipe readers, which releases this process's event loop
 *   whether or not the kill reached every descendant. Cancelling alone let
 *   quest exit on time but left the grandchild running.
 */
async function run(
  argv: readonly string[],
  timeoutMs: number,
  env: Record<string, string | undefined> | undefined,
): Promise<RunResult> {
  const posix = process.platform !== "win32";
  let child: ReturnType<typeof Bun.spawn>;
  try {
    const planned = planStart(argv[0] ?? "", argv.slice(1), env);
    child = Bun.spawn(planned.argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(posix ? { detached: true } : {}),
      env: planned.env,
      ...(planned.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return {
      failure:
        startRefusal(error) ??
        (code === "ENOENT"
          ? `${argv[0]} was not found on PATH.`
          : `${argv[0]} could not be started (${String(code ?? error)}).`),
    };
  }
  if (
    !(child.stdout instanceof ReadableStream) ||
    !(child.stderr instanceof ReadableStream)
  )
    return { failure: `${argv[0]} output streams are unavailable.` };
  const stdoutReader = child.stdout.getReader();
  const stderrReader = child.stderr.getReader();
  const stop = (): void => {
    try {
      if (posix) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // Already gone: nothing left to kill.
    }
    void stdoutReader.cancel().catch(() => undefined);
    void stderrReader.cancel().catch(() => undefined);
    // Do not keep this process alive for pipes a grandchild still holds.
    child.unref();
  };
  const completed = Promise.all([
    child.exited,
    readCapped(stdoutReader),
    readCapped(stderrReader),
  ]);
  // Once the deadline wins, stopping makes this reject with nobody awaiting.
  completed.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  let outcome: Awaited<typeof completed> | "timeout";
  try {
    outcome = await Promise.race([completed, deadline]);
  } catch (error) {
    clearTimeout(timer);
    stop();
    if (error instanceof OutputTooLarge)
      return {
        failure: `${argv.join(" ")} printed more than ${maxPluginOutputBytes} bytes.`,
      };
    throw error;
  }
  clearTimeout(timer);
  if (outcome === "timeout") {
    stop();
    return {
      failure: `${argv.join(" ")} did not finish within ${timeoutMs / 1000}s.`,
    };
  }
  const [exitCode, stdout, stderr] = outcome;
  if (child.signalCode !== null)
    return {
      failure: `${argv.join(" ")} was terminated by ${child.signalCode}.`,
    };
  return { exitCode, stdout, stderr };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps `enabled` only when the runtime reported it as a boolean; a missing
 * or malformed field stays absent rather than being guessed. */
function toListed(
  id: unknown,
  row: Record<string, unknown>,
  scope?: string,
): ListedAgentPlugin | undefined {
  if (typeof id !== "string") return undefined;
  return {
    id,
    ...(typeof row.enabled === "boolean" ? { enabled: row.enabled } : {}),
    ...(typeof row.version === "string" ? { version: row.version } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Claude's scope precedence, deciding first. Managed is administrator
 * policy the user cannot override, so it decides over every other scope
 * (QCLI-381, ruling 28, which supersedes ruling 26(ii) for managed only);
 * below it a local or project setting overrides the user's. */
const claudeScopePrecedence = ["managed", "local", "project", "user", "synced"];

/**
 * `claude plugin list --json`: an array with one row PER SCOPE, each
 * {id, scope, enabled, version, projectPath}. A local or project row
 * carries the projectPath it belongs to, and applies only there, so rows for
 * other projects are dropped and the most specific applicable row decides
 * enablement (QCLI-371 review: a foreign local row read as installed, and a
 * this-project disabled row could be masked by an enabled user row).
 *
 * "Most specific" is the scope first, then, between two applicable rows of
 * the SAME scope, the deeper projectPath (QCLI-379, ruling 29, matching
 * lore-cli dc09ca98): an enabled local row for /p/outer and a disabled one
 * for /p/outer/inner both apply at /p/outer/inner, and the inner one decides
 * there whichever order the runtime lists them in. A row with no projectPath
 * is the least specific. A managed row applies to every project (ruling
 * 28), so it is never dropped for its projectPath.
 */
function decodeClaude(
  parsed: unknown,
  root: string,
): readonly ListedAgentPlugin[] | undefined {
  if (!Array.isArray(parsed)) return undefined;
  const here = canonical(root);
  const byId = new Map<
    string,
    { rank: number; depth: number; listed: ListedAgentPlugin }
  >();
  let decodable = 0;
  for (const row of parsed) {
    if (!isRecord(row) || typeof row.id !== "string") continue;
    decodable += 1;
    // Ranked in printable form, the form the report compares to "managed"
    // (QCLI-381, lore-cli e6d504f6), so a padded "managed " decides first.
    const scope = typeof row.scope === "string" ? printable(row.scope) : "user";
    let depth = 0;
    if (scope !== "managed" && typeof row.projectPath === "string") {
      const project = canonical(row.projectPath);
      if (here !== project && !here.startsWith(`${project}${sep}`)) continue;
      depth = project.length;
    }
    const rank = claudeScopePrecedence.indexOf(scope);
    const effectiveRank = rank < 0 ? claudeScopePrecedence.length : rank;
    const listed = toListed(row.id, row, scope);
    const current = byId.get(row.id);
    // Two applicable managed rows: a disabled one decides, whatever the list
    // order (QCLI-381, opum-agent ruling from lore-cli's LCLI-604 review).
    // It changes only the reported state; a managed row is never acted on.
    const managedDisables =
      scope === "managed" &&
      listed?.enabled === false &&
      current?.listed.enabled !== false;
    const moreSpecific =
      !current ||
      effectiveRank < current.rank ||
      (effectiveRank === current.rank &&
        (depth > current.depth || managedDisables));
    if (listed && moreSpecific)
      byId.set(row.id, { rank: effectiveRank, depth, listed });
  }
  // Rows present but none readable means the shape moved, not that nothing
  // is installed: not-detectable, never not-installed.
  if (parsed.length > 0 && decodable === 0) return undefined;
  return [...byId.values()].map((entry) => entry.listed);
}

/** `codex plugin list --json`: {installed: [{pluginId, enabled, version,
 * ...}], available: [...]}; only `installed` rows are installed. */
function decodeCodex(
  parsed: unknown,
): readonly ListedAgentPlugin[] | undefined {
  if (!isRecord(parsed) || !Array.isArray(parsed.installed)) return undefined;
  const listed = parsed.installed.flatMap((row) => {
    const decoded = isRecord(row) ? toListed(row.pluginId, row) : undefined;
    return decoded ? [decoded] : [];
  });
  if (parsed.installed.length > 0 && listed.length === 0) return undefined;
  return listed;
}

/**
 * The Claude settings files that can disable a plugin for this checkout, in
 * Claude's own precedence below managed: local beats project. Read directly,
 * because `claude plugin list --json` reports the row's install scope rather
 * than the file that overrides it (DEC-238 (a6) Q1, RULED A; the printed
 * `--scope user` remedy fails "already enabled at user scope" under a local
 * override).
 */
const claudeOverrideFiles = [
  { file: ".claude/settings.local.json", scope: "local" },
  { file: ".claude/settings.json", scope: "project" },
] as const;

/** Where a project settings file disables `id`, or undefined. The first file
 * (local before project) that sets the key to ANY boolean decides, as in
 * Claude's own precedence, so an explicit `true` in local stops the search
 * and is no override. A missing, unreadable, non-regular or oversized file
 * sets nothing. */
function readClaudeOverride(
  root: string,
  id: string,
): AgentPluginOverride | undefined {
  for (const candidate of claudeOverrideFiles) {
    let parsed: unknown;
    try {
      const path = join(root, candidate.file);
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > maxPluginOutputBytes) continue;
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const enabled = parsed.enabledPlugins;
    if (!isRecord(enabled) || typeof enabled[id] !== "boolean") continue;
    return enabled[id] === false
      ? { file: candidate.file, scope: candidate.scope }
      : undefined;
  }
  return undefined;
}

/** Reaches each runtime through its public CLI, never its internal files
 * (ADR ruling (d): lore and quest detect the same way). The one exception is
 * Claude's project settings files, read by readClaudeOverride for the file
 * that disables a plugin, which the listing does not report (DEC-238 (a6)
 * Q1, RULED A). Nothing here writes a settings file. */
export class CliAgentPluginPort implements AgentPluginPort {
  constructor(
    private readonly root: string,
    private readonly options: {
      readonly env?: Record<string, string | undefined>;
      readonly listTimeoutMs?: number;
      readonly updateTimeoutMs?: number;
    } = {},
  ) {}

  async list(runtime: AgentRuntime): Promise<AgentPluginListing> {
    const result = await run(
      [runtime, "plugin", "list", "--json"],
      this.options.listTimeoutMs ?? defaultListTimeoutMs,
      this.options.env,
    );
    if ("failure" in result)
      return { kind: "unavailable", reason: result.failure };
    if (result.exitCode !== 0)
      return {
        kind: "unavailable",
        reason: `${runtime} plugin list exited ${result.exitCode}: ${cleanAddresses(result.stderr.trim()).slice(0, 200)}`,
      };
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return {
        kind: "unavailable",
        reason: `${runtime} plugin list --json did not return JSON.`,
      };
    }
    const plugins =
      runtime === "claude"
        ? decodeClaude(parsed, this.root)
        : decodeCodex(parsed);
    return plugins === undefined
      ? {
          kind: "unavailable",
          reason: `${runtime} plugin list --json returned an unrecognised shape.`,
        }
      : {
          kind: "listed",
          plugins:
            runtime === "claude"
              ? plugins.map((plugin) => {
                  const override = readClaudeOverride(this.root, plugin.id);
                  return override ? { ...plugin, override } : plugin;
                })
              : plugins,
        };
  }

  /**
   * Runs each of questPluginUpdateSteps in order on the same runner as the
   * listing (process-group kill on the deadline, output cap), stopping at the
   * first that fails. The deadline is the update budget, per step, never the
   * listing's. A failure is an outcome, never a throw.
   */
  async update(
    runtime: AgentRuntime,
    scope?: string,
  ): Promise<AgentPluginUpdateOutcome> {
    const steps = questPluginUpdateSteps(runtime, scope);
    let completed = 0;
    for (const argv of steps) {
      const result = await run(
        argv,
        this.options.updateTimeoutMs ?? defaultUpdateTimeoutMs,
        this.options.env,
      );
      if ("failure" in result)
        return { ok: false, detail: result.failure, completed };
      if (result.exitCode !== 0)
        return {
          ok: false,
          detail: `${argv.join(" ")} exited ${result.exitCode}: ${cleanAddresses((result.stderr || result.stdout).trim()).slice(0, 300)}`,
          completed,
        };
      completed += 1;
    }
    return {
      ok: true,
      detail: steps.map((argv) => argv.join(" ")).join(" && "),
      completed,
    };
  }
}

/** OPUM_TASKS_AGENT_PLUGINS=off (its pre-rebrand QUEST_AGENT_PLUGINS twin is
 * still honoured until at least 2027-04-01): every runtime reads as not
 * detectable and no runtime CLI is ever started. For a test suite or CI job
 * that must not reach, or update, the machine's real agent install. */
export class DisabledAgentPluginPort implements AgentPluginPort {
  async list(): Promise<AgentPluginListing> {
    return {
      kind: "unavailable",
      reason: "plugin detection is off (OPUM_TASKS_AGENT_PLUGINS=off).",
    };
  }

  async update(): Promise<AgentPluginUpdateOutcome> {
    return {
      ok: false,
      detail: "plugin detection is off (OPUM_TASKS_AGENT_PLUGINS=off).",
      completed: 0,
    };
  }
}

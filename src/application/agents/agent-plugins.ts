import { COMMAND_NAME } from "../../domain/command-name.ts";
import type {
  AgentPluginOverride,
  AgentPluginPort,
  AgentPluginUpdateOutcome,
  AgentRuntime,
} from "../../ports/agent-plugins.ts";
import {
  marketplaceName,
  marketplaceRepository,
  plainScope,
  printable,
  questPluginId,
  questPluginUpdateSteps,
} from "../../domain/agent-plugins.ts";
import type { AgentInstructionTarget } from "./agent-instructions.ts";

export type { AgentRuntime } from "../../ports/agent-plugins.ts";
export {
  plainScope,
  printable,
  questPluginId,
} from "../../domain/agent-plugins.ts";

/**
 * QCLI-371, ADR Amendment 2 (ruling 20): four states. "disabled" is
 * installed with enabled:false and is never reported as installed, because
 * a disabled plugin's skill does not reach the agent. "not-detectable" is
 * reported when the runtime's own CLI could not be asked (absent, failed, or
 * unparseable), and is never folded into "not-installed".
 */
export type AgentPluginState =
  | "installed"
  | "disabled"
  | "not-installed"
  | "not-detectable";

export interface AgentPluginCheck {
  readonly runtime: AgentRuntime;
  readonly id: string;
  readonly state: AgentPluginState;
  readonly version?: string;
  /** The install scope that decided the state, where the runtime has one. */
  readonly scope?: string;
  /**
   * The project settings file that disables this plugin, where one does
   * (DEC-238 (a6), QCLI-531). Absent means no project file sets it, so the
   * runtime's own deciding scope is the one to name.
   */
  readonly override?: AgentPluginOverride;
  /** Why the state is not-detectable. */
  readonly reason?: string;
  /** What to run next, printed and never executed by init or --check. */
  readonly remedy?: string;
}

/** The outcome of `agents --update-instructions`' plugin step. */
export interface AgentPluginUpdateReport extends AgentPluginCheck {
  /** "ran" only for an installed plugin; every other state is reported with
   * its remedy and nothing is run (ruling 21: never install, never enable). */
  readonly update: "ran" | "not-run";
  readonly updateOk?: boolean;
  readonly updateDetail?: string;
}

/** The runtime whose plugin serves an instruction target; antigravity has
 * no marketplace plugin, so it gets no check. */
export function runtimeForTarget(
  target: AgentInstructionTarget | undefined,
): AgentRuntime | undefined {
  if (target === "claude") return "claude";
  if (target === "codex" || target === undefined) return "codex";
  return undefined;
}

/**
 * Whether a Claude plugin's deciding scope cannot be named in a command
 * (QCLI-383). Ruling 26 (iii): a Claude update names its deciding scope and
 * never touches a row the reported state did not come from. A command without
 * `--scope` acts at Claude's DEFAULT scope, which may be a different row, so
 * where the scope cannot be named quest neither runs nor prints a command.
 * lore-cli's claudeScopeUnnamable at 46133fc0 (LCLI-593 review finding b).
 */
function claudeScopeUnnamable(
  runtime: AgentRuntime,
  scope: string | undefined,
): boolean {
  return runtime === "claude" && plainScope(scope) === undefined;
}

/** The remedy, as prose rather than a runnable command, for a Claude plugin
 * whose scope cannot be named. lore-cli's UNNAMABLE_SCOPE_REMEDY at 46133fc0
 * with the plugin id and the CLI's own name swapped (ADR ruling (d)). */
export const unnamableScopeRemedy = `the Claude scope that decided this state cannot be named safely in a command, so ${COMMAND_NAME} prints none: run \`claude plugin list --json\`, find the ${questPluginId} row that applies to this project, and act on it with that row's own --scope`;

/** The remedy for a Claude plugin whose deciding row is managed (QCLI-381,
 * ruling 28): administrator policy, so no command the user could run. One
 * string for installed and disabled alike and no OS path, agreed with
 * lore-cli (LCLI-604) under ruling (d), plugin id swapped. */
export const managedScopeRemedy = `managed by your Claude Code administrator: ${questPluginId} is set in the managed settings, which only an administrator can change`;

/** DEC-238 (a9) 7: a disabling managed row gets no command, and this text. An
 * installed managed row keeps managedScopeRemedy, since nothing there is
 * disabled. */
export const managedScopeDisabledRemedy =
  "an administrator's managed setting disables it";

/** A managed deciding row is never updated or enabled (ruling 28). */
function claudeScopeManaged(
  runtime: AgentRuntime,
  scope: string | undefined,
): boolean {
  return runtime === "claude" && scope === "managed";
}

/** ` --scope <scope>`, or nothing when the scope is absent or not a token. */
function scopeFlag(scope: string | undefined): string {
  const token = plainScope(scope);
  return token !== undefined ? ` --scope ${token}` : "";
}

/** The command that updates an installed plugin, naming its deciding scope
 * (ruling 26 iii): the same steps the adapter runs (QCLI-384). */
export function questPluginUpdateCommand(
  runtime: AgentRuntime,
  scope?: string,
): string {
  return questPluginUpdateSteps(runtime, scope)
    .map((argv) => argv.join(" "))
    .join(" && ");
}

/** The managed not-run detail agreed with lore-cli (LCLI-604, LCLI-608). */
const managedScopeUpdateDetail =
  "the deciding row is managed by your Claude Code administrator, so it is never updated";

/**
 * Ruling 25: the Codex upgrade's marketplace-wide side effect is said where
 * it happens, in the command's own output. lore-cli's CODEX_MARKETPLACE_NOTICE
 * at 46133fc0 with the plugin names swapped (QCLI-384).
 */
export const codexMarketplaceNotice = `\`codex plugin marketplace upgrade ${marketplaceName}\` refreshes every ${marketplaceName} plugin installed in Codex (opum-lore included), not only ${questPluginId}`;

/**
 * The Codex update's detail, worded by how far it got (QCLI-384, lore-cli
 * codexUpdateDetail at 46133fc0). The all-plugins notice is said only when
 * the marketplace upgrade actually ran to success: a failed or timed-out
 * upgrade refreshed nothing quest can vouch for. When the upgrade succeeded
 * and the re-add then failed, the refresh of every opum plugin has ALREADY
 * happened, and the detail says so.
 */
function codexUpdateDetail(
  detail: string,
  outcome: AgentPluginUpdateOutcome,
): string {
  if (outcome.completed < 1) return detail;
  if (outcome.ok) return `${detail}; note: ${codexMarketplaceNotice}`;
  return `${detail}; note: \`codex plugin marketplace upgrade ${marketplaceName}\` had already succeeded, so every ${marketplaceName} plugin installed in Codex (opum-lore included) was refreshed; only re-adding ${questPluginId} failed`;
}

/**
 * Why an update did not run: updateDetail on every not-run report (QCLI-384).
 * lore-cli's notRunDetail (46133fc0, e6d504f6) with its command swapped for
 * this CLI's and its own name swapped (ruled on QCLI-383). Managed first
 * (ruling 28, LCLI-608), so no detail on a managed row mentions enabling or
 * a runnable update.
 */
function notRunDetail(check: AgentPluginCheck, runtimeNamed: boolean): string {
  if (
    (check.state === "installed" || check.state === "disabled") &&
    claudeScopeManaged(check.runtime, check.scope)
  )
    return managedScopeUpdateDetail;
  if (!runtimeNamed)
    // Rulings 25 and 27: a call naming no runtime is not consent to updating one.
    return `this call named no runtime, so it updates none; \`${COMMAND_NAME} agents --update-instructions --target ${check.runtime}\` updates this one`;
  switch (check.state) {
    case "disabled":
      return `${COMMAND_NAME} agents never enables a disabled plugin; enable it with the remedy, then update`;
    case "not-installed":
      return `${COMMAND_NAME} agents never installs a plugin; install it with the remedy`;
    default:
      return "the plugin state could not be read, so nothing was run";
  }
}

function remedyFor(
  runtime: AgentRuntime,
  state: AgentPluginState,
  scope?: string,
  override?: AgentPluginOverride,
): string | undefined {
  const cli = runtime === "claude" ? "claude" : "codex";
  if (state === "not-installed")
    return runtime === "claude"
      ? `${cli} plugin marketplace add ${marketplaceRepository} && ${cli} plugin install ${questPluginId}`
      : `${cli} plugin marketplace add ${marketplaceRepository} && ${cli} plugin add ${questPluginId}`;
  // Ruling 28: no `--scope managed` command is ever offered; only an
  // administrator can change a managed row.
  if (state === "disabled" && claudeScopeManaged(runtime, scope))
    return managedScopeDisabledRemedy;
  if (state === "installed" && claudeScopeManaged(runtime, scope))
    return managedScopeRemedy;
  // DEC-238 (a6) Q1 / (a9) 7: an override only exists on a disabled row, and
  // its remedy always names `--scope local`: the listing's install scope
  // fails "already enabled at user scope", and for a committed project file
  // local is the machine-only scope that outranks it.
  const commandScope = override === undefined ? scope : "local";
  // An unscoped `claude plugin enable`/`update` would act at Claude's default
  // scope, which may not be the row this state came from (ruling 26 iii), so
  // no command is offered at all.
  if (
    (state === "disabled" || state === "installed") &&
    claudeScopeUnnamable(runtime, commandScope)
  )
    return unnamableScopeRemedy;
  if (state === "disabled")
    // Codex has no enable command (codex-cli 0.155.1); enablement is this
    // config key, which is what its own list command reads.
    return runtime === "claude"
      ? `${cli} plugin enable ${questPluginId}${scopeFlag(commandScope)}`
      : `set enabled = true under [plugins."${questPluginId}"] in $CODEX_HOME/config.toml (default ~/.codex/config.toml)`;
  if (state === "installed") return questPluginUpdateCommand(runtime, scope);
  return undefined;
}

/** Detects the opum-tasks plugin through the runtime's own list command.
 * Read-only: init and --check call only this (ruling 19). */
export async function detectQuestPlugin(
  port: AgentPluginPort,
  runtime: AgentRuntime,
): Promise<AgentPluginCheck> {
  const listing = await port.list(runtime);
  if (listing.kind === "unavailable")
    return {
      runtime,
      id: questPluginId,
      state: "not-detectable",
      reason: printable(listing.reason),
    };
  const row = listing.plugins.find((plugin) => plugin.id === questPluginId);
  const state: AgentPluginState =
    row === undefined
      ? "not-installed"
      : row.enabled === false
        ? "disabled"
        : "installed";
  const version =
    row?.version !== undefined ? printable(row.version) : undefined;
  const scope = row?.scope !== undefined ? printable(row.scope) : undefined;
  // Only a disabled, non-managed row carries an override (finding 1(b)): on
  // any other state the file is not what decided the reported state, and the
  // update path must never act on it.
  const override =
    state === "disabled" && !claudeScopeManaged(runtime, scope)
      ? row?.override
      : undefined;
  const remedy = remedyFor(runtime, state, scope, override);
  return {
    runtime,
    id: questPluginId,
    state,
    ...(version ? { version } : {}),
    ...(scope ? { scope } : {}),
    ...(override ? { override } : {}),
    ...(remedy !== undefined ? { remedy } : {}),
  };
}

/**
 * The manual update command's plugin step (ruling 19, second bullet):
 * invoking `agents --update-instructions` is consent to updating an
 * installed plugin, so it runs the update. It is not consent to installing
 * or enabling one (ruling 21), so every other state is only reported.
 */
export async function updateQuestPlugin(
  port: AgentPluginPort,
  runtime: AgentRuntime,
  runtimeNamed: boolean,
): Promise<AgentPluginUpdateReport> {
  const detected = await detectQuestPlugin(port, runtime);
  // Ruling 28: a managed deciding row is never updated or enabled, and no
  // `--scope managed` reaches the argv; notRunDetail says so first. Ruling
  // 25: consent covers only a runtime the user NAMED with --target. Ruling
  // 21: only an installed plugin is updated.
  if (
    claudeScopeManaged(runtime, detected.scope) ||
    detected.state !== "installed" ||
    !runtimeNamed
  )
    return {
      ...detected,
      update: "not-run",
      updateDetail: notRunDetail(detected, runtimeNamed),
    };
  // Ruling 26 (iii): an update names its deciding scope and never updates a
  // row the reported state did not come from. No settings override reaches
  // here: it is attached to disabled rows only, which never update, and
  // nothing on this path writes a settings file (DEC-238 (a9)).
  if (claudeScopeUnnamable(runtime, detected.scope))
    return {
      ...detected,
      update: "not-run",
      updateDetail: "the deciding scope could not be named in a command",
    };
  const outcome = await port.update(runtime, plainScope(detected.scope));
  const { remedy: _remedy, ...rest } = detected;
  const detail = printable(outcome.detail);
  return {
    ...rest,
    update: "ran",
    updateOk: outcome.ok,
    updateDetail:
      runtime === "codex" ? codexUpdateDetail(detail, outcome) : detail,
    // A failed update keeps its command visible so it can be run by hand.
    ...(outcome.ok
      ? {}
      : { remedy: questPluginUpdateCommand(runtime, detected.scope) }),
  };
}

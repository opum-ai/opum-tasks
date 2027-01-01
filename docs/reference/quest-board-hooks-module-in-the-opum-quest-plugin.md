---
# yaml-language-server: $schema=../../.lore/schemas/reference.schema.json
type: Reference
title: Quest board hooks module in the opum-quest plugin
tags:
  - quest-board
  - opum-quest
  - plugin
  - hooks
  - mod
summary: "Design, gates and limits of the Quest board mod shipped in the opum-quest plugin: the execution choices, the alternatives rejected, and which half of its qualification runs only on a machine."
timestamp: 2026-10-02T16:50:38.326Z
---

# Quest board hooks module in the opum-quest plugin

The `opum-quest` plugin ships two things from this repository: the `quest` skill
and a Claude Code **hooks module** — the Quest board, a pane listing the tasks
being worked on in the session's own repository and editable there. This doc
records what the module is, the execution choices behind it, the alternatives
that were rejected, and the one half of its qualification that runs only on a
machine.

Built under [QCLI-431](../../.quest/tasks/QCLI-431.json), from the design brief
at `opum-doc` `docs/reference/quest-board-mod-design-brief.md` and a
session-local prototype. Fleet mode — the pane's read of every Quest workspace
under a discovered root — was **removed** by
[QCLI-490](../../.quest/completed/QCLI-490.json) under DEC-172 (4bg) item 1 (a):
the board, the alerts and the `dashboard` tool read this session's own
repository and nothing else.

## What the module is

| Path | What it holds |
|---|---|
| `plugin/hooks/register.tsx` | The pane: list and kanban tabs, search, status picker, detail with acceptance criteria, comments and the latest note, collapse. |
| `plugin/hooks/quest.ts` | Argv building, both `task list` parsers, coverage parsing, and the session's own repository name — split out so they are testable without a surface. |
| `plugin/types/index.d.ts` | The module's state contract and its drawn shapes. |
| `tests/` | Three engine test files, run by Claude Code's own runner. |
| `plugin/.claude-plugin/plugin.json` | The manifest: the types contract and the actor option. |
| `scripts/mod-test.mjs` | Stages what the plugin ships and runs the three tools against the stage. |

## Auto-start, the clocks, and what a refresh does (QCLI-490, DEC-172 (4bg) item 1)

`session.start` opens a pane, registers a clock and runs its initial read-back
**only in a process a person is at the prompt of**. When `!e.isInteractive` (a
headless `-p` run, the SDK, a dynamic-workflow child) or
`$.env.get("CLAUDECODE") === "1"` (a teammate), it registers the `dashboard`
tool and stops: no pane, no clock and no read, so the process spawns no child at
all for a view nobody draws. That is the 2026-10-12 host-load incident's fix —
host load reached ~315 with every Claude process opening the board and re-reading
on its own clock. An explicit open by the person (the tool, or the band's
button) still works in a gated process, and starts the clock from then on.

The clocks are **once per process** and cancelled at `session.end`:

- **The refresh clock** (60 s) is registered behind a module guard, its handle
  kept, and it does its work only while the pane is shown.
- **The alerts clock** (120 s) is once per process too, and cancelled the same
  way.
- **The WHOLE tick callback is guarded in flight.** A tick that finds the
  previous one still running is **skipped**, never stacked — the incident's
  shape was a `void (async …)` callback returning at once while the next tick
  started on top of it.
- **A person's explicit refresh that finds a read in flight is COALESCED, not
  dropped**: one more read runs after the current one, with the view as it
  stands then. Dropping it left the board drawing the view the person had
  already replaced.
- **No clock tick spends more than three subprocesses on its own work**, and
  every subprocess carries a timeout. The refresh tick runs two — one
  `task list` and one `git status`. The alerts tick runs its two reads plus,
  still inside the same budget, the one `task view` it uses to tell a Done
  task from a Closed one; a tick with more departed tasks than the budget
  allows classifies what it can and carries the rest into the next tick
  rather than dropping them. The first alerts check of a session also
  searches for the tracker command, adding up to two `--version` probes
  (`opum-tasks`, then `quest` if the first is missing), so that check can
  start up to five subprocesses; later checks reuse the command found and use
  two for the two reads, with the `task view` still inside the tick's budget
  of three.

The counts this rests on — real processes spawned and watched, both ways, with
the gate removed as a control and an eight-process soak — are in
[QCLI-490](../../.quest/completed/QCLI-490.json).

## The plugin has its own folder

Since [OTSK-754](../../.quest/tasks/OTSK-754.json) everything the plugin ships is
in `plugin/`: the manifest, the hooks module, its types, the two skills and a
copy of `LICENSE`. This replaces the earlier choice to keep the plugin root at
the repository root. That choice avoided restructuring a shipped plugin and
changing its marketplace entry from a ref pin to a `git-subdir` source. The
reason to change it: with the root as the plugin, every install downloaded the
whole repository, platform programs included, for a plugin of seven files. The
plugin has its own folder; installs are smaller.

- `tests/` stays at the repository root. The engine's runner takes every
  `*.test.ts`/`*.test.tsx` under the directory it is given, so the module is
  tested against a **stage**, a temp directory `scripts/mod-test.mjs` builds from
  the contents of `plugin/` with `tests/` beside them.
- `test/otsk754-plugin-folder.test.ts` holds the folder to its file list, the
  licence to the root `LICENSE` and the manifest's version to `package.json`.
- `scripts/check-plugin-folder.mjs <commit>` proves, once per commit pin, that
  the folder holds the same bytes and modes as the plugin of `v1.0.2`.

This is recorded as an execution choice, not an ADR. Under the operating
model's design authority every ADR is the operator's, including one about a
single component.

## What runs where

`scripts/mod-test.mjs` has three steps, and it names the state each reached.

- **`claude plugin validate --strict`** — real everywhere, including CI.
  `--strict` is the validator's CI arm: it fails on unrecognized fields and
  missing metadata that the runtime merely tolerates. Since OTSK-451 (Claude
  Code 2.1.353) it also typechecks the hooks module and the mod's tests with
  the engine's own types, and its TypeScript diagnostics are the mod's CI
  typecheck. The runner reads its `--json` report and judges it through
  `scripts/mod-validate-report.mjs`: every manifest, content and directory
  finding fails except `ICON_MISSING`, allowed by that exact code only until
  the Opum Tasks icon exists (opum-doc ruling Q2 B, OTSK-451; OTSK-705 drops
  the allowance). It also plants two invalid probes — `hooks/typecheck-probe.ts`
  and `tests/typecheck-probe.test.tsx` — and requires BOTH to come back as TS
  diagnostics, so a validator that reports zero TypeScript files checked, or
  checks only hooks/ or only `.ts` files, fails rather than passing by absence.
  `README.md` is staged with the plugin, since the plugin directory reads it
  and its absence is `README_MISSING`.
- **`claude plugin test`** — real everywhere, including CI. Measured on a clean
  `HOME` with no credentials: both this and `validate` run and need neither, so
  the CI job installs only the CLI.
- **`tsc` against the engine's TypeScript declaration** — **machine-local**.
  (The validator's own TypeScript diagnostics above are what CI gates on; the
  `tsc` arm remains the local extra check.)

The gate runs `--strict` against the stage rather than against the checkout, so
it reads exactly the plugin's files and the module's tests. It also runs the
tools from the stage: measured with Claude Code 2.1.358, `claude plugin test` is
refused in an untrusted folder that holds both `plugin` and `test`, as the
repository root now does. A person running it by hand starts it elsewhere.

The typecheck is machine-local by construction, not by preference. The engine
writes its declaration beside a module only when a **session** loads that module
from a folder the person owns; `claude plugin test` does not write one. Measured
directly: after `claude plugin test` ran against a stage, the stage's
`.claude-plugin/` held `plugin.json` and nothing else. The runner therefore uses
the copy the `plugin-authoring` skill leaves in the machine's temp directory,
preferring one whose own first line names the running Claude Code version, and
when neither exists only that extra step is skipped: the closing line says
`Typecheck: checked by "claude plugin validate" <version>; the extra local tsc
step did not run (no declaration on this machine)`, naming the check that did
run and the version whose own declaration it used, rather than printing the
same sentence it prints on success. The difference between the states is
invisible in an exit code, and an exit code is what CI reads.

**What would change this: the engine writing its declaration under
`claude plugin test`.** Then the `tsc` arm becomes gateable in CI with no
change here. Since OTSK-451 the CLI's own `claude plugin validate --strict`
typechecks the module and its tests with the engine's types (Claude Code
2.1.353), and that is what CI gates on — a positive probe keeps it from
passing by absence — while the `tsc` arm above still needs a declaration.

**The alternative rejected** is vendoring the declaration into the repository: a
746 KB, 20,112-line file whose own header says *"EARLY ACCESS: this surface may
change between releases without notice"*. Its lifecycle would move with every
CLI version, against a fleet that is deliberately frozen on one — a maintenance
cost larger than the coverage it buys. So the typecheck's guarantee in CI is
`validate`'s own TypeScript diagnostics on the module and its tests, which is
real but narrower.

## The id-collision window, and what the pane owes

`quest task create` takes the next id from the working tree plus every **local**
ref. A record that is written but not committed is therefore invisible to this
repository's *other* checkouts, and a create in one of those mints the same id.

Reproduced while building this: two worktrees of one repository, a create on
`main` left uncommitted, then a create on a branch — **both minted `T-1`**.
Committing the first closed the window and the next create minted `T-2`.

The pane cannot close that window. Only landing the record does, and a pane that
commits to Git on the person's behalf would be writing outside the Quest
lifecycle commands its write boundary is defined by. What it owes the person is
the window being **legible at the moment it opens**: the unlanded banner names
what an uncommitted record costs, and that read is lazy — from the session start
*or* the first read — because it previously ran only from `session.start`, which
`claude plugin test` never fires, so a kit-mounted pane drew no window at all.
No window looks exactly like nothing worth warning about.

The detection half is a CLI change and is filed separately: `quest task list
--across-refs` treats the same id on two refs as two *states* of one task and
picks no winner, which is right for one task whose status differs across refs
and silently wrong for a genuine collision. See
[QCLI-432](../../.quest/tasks/QCLI-432.json).

## Scope deliberately not taken

- **Keyboard card movement on the kanban** (brief recommendation 5) is deferred.
  The list tab carries every edit; card movement is new behaviour and new test
  surface that was not asked for.
- **Editing from a view of other repositories** is not reached, and can no
  longer arise: fleet mode went with QCLI-490, so the board only ever draws the
  one repository the pane may write in.
- **The actor identity for pane edits** is the operator's: the plugin's `actor` option, else `git config user.name`, else the edit is refused (OTSK-708).

## Where the module meets the repository's own gates

The module is invisible to both gates that already existed: `bun run typecheck`'s
tsconfig covers `src` and `test`, and `bun test` cannot run the module at all —
measured, a bare `bun test` collects all three module test files and fails each
on `Cannot find module 'claude-code/testing'`, the engine's kit, which exists
only under the engine's runner.

So the repository's gates name it explicitly: `bun run check` ends with
`test:mod`, `scripts/qualification/prepublish.mjs` carries a `mod` gate (which
is what makes it a CI result rather than a local habit), and the
prepublication-qualification workflow installs the pinned Claude Code CLI and
watches `plugin/**`, `tests/**` and `scripts/mod-test.mjs`. Since OTSK-451 the
pin is `@anthropic-ai/claude-code` **2.1.358**, written in ONE place —
`scripts/mod-claude-version.mjs`, which the workflow's install step reads —
with the sha256 of the linux-x64 binary the runner installs recorded beside it
and asserted in the job; a pinned version without a recorded hash is refused
unrun. 2.1.287 did not typecheck the module at all; the mod gate inside
source-gates now runs the validator's TypeScript diagnostics.

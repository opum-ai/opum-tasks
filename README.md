# opum-tasks

> A deterministic, LLM-free task tracker CLI — the record layer coding agents
> and humans write to, and that tools like `opum-context` couple to over JSON.

`opum-tasks` is the tracker of record for repository-resident work: tasks, drafts,
decisions, and milestones live as plain JSON under `.opum/tasks/` in a fresh
workspace, committed to Git alongside the code they describe. An older `.quest/`
workspace still reads its records, but every write there is refused (exit 6)
until it moves to `.opum/tasks/` with `opum-tasks migrate`. There is no server, no database, and no LLM in `opum-tasks`'s core —
every command is deterministic, reproducible, and CI/agent-safe (non-interactive
by default, stable semantic exit codes, machine-readable `--json`).

- Built on **Bun + TypeScript** with an exact-pinned **Commander** parser; a
  versioned capability manifest (`opum-tasks manifest --json`) is the live,
  authoritative description of the command surface.
- Published on npm as **`@opum-ai/tasks`** (bin `opum-tasks`) with six
  exact-pinned platform packages, including Windows ARM64.
- The agent bridge is a generated managed block in **`CLAUDE.md`**,
  **`AGENTS.md`**, or **`GEMINI.md`** (Claude Code, Codex/OpenCode/pi/etc., and
  Google Antigravity/Gemini CLI respectively) plus `opum-tasks instructions` for
  just-in-time, task-shaped guidance.

> **Status: released.** The release tag, the qualified workflow artifacts, all
> seven public `@opum-ai/tasks*` npm packages, and a clean registry install
> agree on one published version. This file deliberately does not restate that
> number, and `bun run check:packages` fails the release if it reappears: a
> version hand-maintained here goes stale the moment the next release lands,
> and because `README.md` ships inside the tarball, the npm page then
> advertises the wrong one permanently -- version pages are immutable. npm and
> the repository's tags both show the current version already. Releases are
> qualified in lockstep with `@opum-ai/context`.

---

## The headline: every write declares who made it

`opum-tasks` never accepts an anonymous write. Every command that mutates a
record — `task create`, `task edit`, `task complete`, and the rest — requires
an explicit actor declaration:

```bash
opum-tasks task edit QCLI-1 --status "In Progress" \
  --actor alex --actor-kind human
```

or, when the actor performing the write is an agent rather than the human it
answers to:

```bash
opum-tasks task edit QCLI-1 --status "In Progress" \
  --actor my-agent-session --actor-kind delegated-agent \
  --accountable-human alex
```

A missing `--actor-kind` is rejected outright ("Tracker writes require an
explicit actor declaration"); an invalid value names itself and lists the
valid kinds. Tasks refuses a write until the caller says who acts and, for
an agent, which person answers for it. In 1.0 this is a check at the moment
of writing: most changes to a task record do not keep these names. Two things
record who acted: blocking or unblocking a task, and answering or withdrawing
a question. No command of 1.0 records the person who answers for an agent.

Tools couple to `opum-tasks` the same way `opum-tasks` couples to Git: by reading its
deterministic JSON, never by parsing prose or editing `.opum/tasks/` files
directly (or `.quest/` in an older workspace). `opum-context` is the reference
consumer.

---

## Install

The package and bin are `@opum-ai/tasks` and `opum-tasks`:

```bash
# Node / npm
npx @opum-ai/tasks --help

# Bun
bunx @opum-ai/tasks --help

# Global npm install
npm install -g @opum-ai/tasks
```

If you have the older package `@opum-ai/quest`, its command name is `quest`.

`npx @opum-ai/tasks` and `bunx @opum-ai/tasks` run the CLI without putting `opum-tasks` on your PATH, and a project install puts only `node_modules/.bin/opum-tasks` in the project. For `npx @opum-ai/tasks` or `bunx @opum-ai/tasks`, replace `opum-tasks` with `npx @opum-ai/tasks` or `bunx @opum-ai/tasks` in every command below; from a project install, run `npx opum-tasks` or `bunx opum-tasks` in its place; or install it globally with `npm install -g @opum-ai/tasks` so `opum-tasks` is on your PATH.

The launcher installs only the matching script-free platform package for your
OS/architecture, so a current install requires no install-script approval
exception. There is no native addon and nothing to compile locally.

Or add it to a project:

```bash
bun add -d @opum-ai/tasks   # or: npm i -D @opum-ai/tasks
```

The npm package is a dual artifact: a tiny Node `.cjs` launcher plus a
per-platform compiled binary (built with `bun build --compile`), delivered as
`optionalDependencies` — macOS, Linux, and Windows, each on `x64` and `arm64`.

Opum Tasks does not read `.env` or `bunfig.toml` from the current folder when Node starts it, which is what npm sets up; set variables in your shell. If Bun starts it (`bunx --bun`, or `bunx` without Node), Bun itself reads those files first.

---

## Quickstart

Every command is non-interactive by default and emits stable, semantic exit
codes. Output has three modes: pretty (default, color on a TTY), `--plain`
(ANSI-free stable text), and `--json` (a `{schemaVersion, kind, data}`
envelope on stdout, with errors on stderr as `{error_type, message, hint}`).
The one interactive path is `opum-tasks init` on a bare TTY invocation, which runs
a guided setup (project name, task ID prefix, a multi-select for which
instruction file(s) to write) — any flag or a non-TTY stdin runs it fully
non-interactively instead.

```bash
# 1. Initialize an Opum Tasks workspace in the current Git worktree.
opum-tasks init --name "My Project" --task-id-prefix ABC

# 2. Create a task. Every write needs an actor.
opum-tasks task create "Fix the flaky retry loop" \
  --description "Retries don't back off; a burst of failures thundering-herds the API." \
  --acceptance-criteria '["Retry loop applies exponential backoff with jitter"]' \
  --actor alex --actor-kind human

# 3. Move it forward.
opum-tasks task edit ABC-1 --status "In Progress" --actor alex --actor-kind human

# 4. See what's actually ready to work — dependencies resolved, blockers respected.
opum-tasks task list --ready --json

# 5. Finish it with evidence, not on faith.
opum-tasks task edit ABC-1 --check-ac 1 --actor alex --actor-kind human
opum-tasks task edit ABC-1 --final-summary "Added exponential backoff with jitter; verified via the retry-storm test." \
  --actor alex --actor-kind human
opum-tasks task complete ABC-1 --actor alex --actor-kind human
```

`--json` is the additive-only machine contract:

```bash
$ opum-tasks task view ABC-1 --json
{
  "schemaVersion": 1,
  "kind": "task.view",
  "data": { "id": "ABC-1", "status": "Done", "title": "Fix the flaky retry loop", "..." : "..." },
  "principal": null
}
```

Semantic exit codes (uniform across commands, matching `opum-context`'s own
convention): `0` success, `1` uncaught, `2` usage, `3` not found, `4` denied,
`5` conflict, `6` validation or drift. The full, live command surface is
self-describing: `opum-tasks manifest --json` lists every command with its kind and
whether it mutates; `opum-tasks help <command>` shows flags, fields, and examples
for any command, including two-word ones (`opum-tasks help task edit`).

---

## How coding agents use opum-tasks

`opum-tasks` is CLI-first for humans **and** agents. Its agent bridge is generated,
not bespoke:

- `opum-tasks agents --update-instructions --target claude|codex|antigravity`
  writes (or refreshes) a managed block in `CLAUDE.md`, `AGENTS.md`, or
  `GEMINI.md` pointing an agent at `opum-tasks instructions` and the write
  contract above.
- `opum-tasks instructions overview` — and the more specific `opum-tasks instructions
  task-creation` / `task-execution` / `task-finalization` / `workspace` —
  print task-shaped guidance on demand for any agent or human, so onboarding
  doesn't depend on a human reading a wiki page first.
- `opum-tasks agents --check --require-installed --target <target>` verifies an
  installed instructions block is current, for CI: exit `0` on current
  instructions (including a version-only diff on a routine bump), exit `6` on
  missing, drifted, or malformed ones.

An agent's typical loop: run `opum-tasks instructions overview` before answering or
acting, read/search/create/update tasks with `--json` and an explicit actor,
and check acceptance criteria only with evidence in hand.

---

## Migrating from Backlog.md

`opum-tasks migration backlog preview --source <path> --json` previews a
Backlog.md-to-Quest cutover — digest, mappings, and (with
`--preserve-source-ids`) exactly what a dotted-subtask renumbering would
change — before `opum-tasks migration backlog apply` commits to it. See the
[Backlog adoption and migration playbook](docs/reference/quest-cli-backlog-adoption-and-migration-playbook.md).

---

## Documentation

The full design lives in this repo's OKF bundle under
[`docs/`](docs/index.md), authored and kept coherent with [`opum-context`](https://github.com/opum-ai/opum-context):

- [Documentation index](docs/index.md) — the OKF root and reading hub.
- [Component charter](docs/reference/quest-cli-component-charter.md) — what
  this repository owns, consumes, and routes elsewhere.
- [Package and release runbook](docs/runbooks/quest-cli-package-and-release.md)
  and [operations runbook](docs/runbooks/quest-cli-operations.md).
- [ADRs](docs/adr/index.md) — the significant, hard-to-reverse decisions.

---

## Contributing

This is a public repository (`main` + `dev`; `dev` is the default branch,
`main` is the release branch, fast-forward only). See
[CONTRIBUTING](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and
[SECURITY](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Opum AI.

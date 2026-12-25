# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately — do **not** open a public issue.

- Preferred: GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
  ("Report a vulnerability" under the repository's **Security** tab).
- Or email **jeremy.newhouse@salientdata.ai**.

We will acknowledge your report and work with you on a fix and coordinated disclosure.

## Secrets & tokens

`opum-tasks` never stores or reads credentials: it has no API token and no
environment variable of its own carrying a secret. It starts other programs,
which use their own sign-in:

- `git`, for work in the current repository. `task list --across-refs` also
  contacts `origin` (`git ls-remote`, `git fetch`).
- `gh`, only when `origin` is on GitHub: `task list --across-refs` without
  `--ref` or `--pr` lists open pull requests.
- `claude` or `codex`: `init` and `agents`, for a Claude or Codex target, can
  ask for the plugin list. `agents --update-instructions --target claude|codex`
  also updates an installed `opum-tasks` plugin (for Codex, it refreshes the
  `opum` marketplace). `OPUM_TASKS_AGENT_PLUGINS=off` skips both.
- `ps`, on macOS, to find child processes when the launcher has gone.

Tasks does not repeat what Git or `gh` say about a remote: it names what
failed in its own words, and removes names, passwords and tokens from
addresses in other messages.

On Windows, a command file among these runs through Node or `cmd.exe`.
`quest browser` (only with the `@opum-ai/quest` alias) opens a loopback port
and serves a read-only overview and board of the workspace with no password.
It answers only requests for `127.0.0.1`, `localhost` and `[::1]` with its
own port. Any program on this computer can read them while it runs.

`.opum/tasks/` (`.quest/` in an older workspace) — task, question, draft,
decision, and milestone records — is committed to Git and must contain **no
secrets**. Where a record names who acted or wrote, it is a name, never a
credential: blocking or unblocking a task stores the acting name in the task
record, answering or withdrawing a question records who did it in the question
record, and a comment's author stands in the task record — written by the
caller, not checked. Tasks refuses a write until the caller says who acts and, for an
agent, which person answers for it, but in 1.0 that is a check at the
moment of writing: most changes to a task record do not keep these names,
and no command of 1.0 records the person who answers for an agent. Do not
put a token, password, or private key in a task field, comment, or
implementation note.

## Scope & supported versions

`opum-tasks` is at 1.x; security fixes target the latest release on `main`. As
it operates directly on the Git worktree it is run in (reading and
writing `.opum/tasks/`; the records in an older `.quest/` are only read until
`opum-tasks migrate` moves them, though `init --reconfigure` can still rewrite
its `workspace.toml`), keep it updated to a current release, and review the
[Git/filesystem and concurrency threat model](docs/reference/quest-cli-git-filesystem-and-concurrency-threat-model.md)
if you are integrating it into automation that writes to a shared
repository.

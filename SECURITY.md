# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately — do **not** open a public issue.

- Preferred: GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
  ("Report a vulnerability" under the repository's **Security** tab).
- Or email **jeremy.newhouse@salientdata.ai**.

We will acknowledge your report and work with you on a fix and coordinated disclosure.

## Secrets & tokens

`quest` never stores or reads credentials. It has no external-service
integration, no API token, and no environment variable carrying a secret —
its only external interaction is the local `git` binary on `PATH`, invoked
for ordinary read/write operations against the current worktree.

`.quest/` — task, draft, decision, and milestone records — is committed to
Git and must contain **no secrets**. What stands in a task record is a name
of who acted, never a credential: blocking or unblocking a task stores the
acting name, answering or withdrawing a question records who did it, and a
comment's author stands in the file too — written by the caller, not
checked. Tasks refuses a write until the caller says who acts and, for an
agent, which person answers for it, but in 1.0 that is a check at the
moment of writing: most changes to a task record do not keep these names,
and no command of 1.0 records the person who answers for an agent. Do not
put a token, password, or private key in a task field, comment, or
implementation note.

## Scope & supported versions

`opum-tasks` is at 1.x; security fixes target the latest release on `main`. As
it operates directly on the Git worktree it is run in (reading and
writing `.opum/tasks/`, or `.quest/` in an older workspace), keep it updated
to a current release, and review the
[Git/filesystem and concurrency threat model](docs/reference/quest-cli-git-filesystem-and-concurrency-threat-model.md)
if you are integrating it into automation that writes to a shared
repository.

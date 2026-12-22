---
name: tasks
description: "Drive this repo's task tracker with the opum-tasks CLI instead of editing backlog/tracker state directly. Use whenever creating, listing, viewing, editing, completing, or archiving tasks, drafts, milestones, or decisions in a Quest-initialized workspace. Run `opum-tasks instructions --list` for the workflow guides and `opum-tasks help [command]` for full usage."
---

# opum-tasks — tracker CLI
If `opum-tasks` is not found, use `quest` in its place: that is the command name of the older package, `@opum-ai/quest`.

This skill is a pointer, not a manual, installed from the `opum-tasks` Claude Code
plugin rather than generated into this repository. The guidance ships inside the CLI,
so it cannot drift from the release you have installed:

- `opum-tasks instructions --list` — the workflow guides, one line each.
- `opum-tasks instructions overview` — start here.
- `opum-tasks instructions` — the versioned protocol block Quest manages in your instructions file (AGENTS.md, CLAUDE.md, or GEMINI.md).
- `opum-tasks help [command]` — exact flags; `opum-tasks manifest --json` for the machine registry.

When the person says "tasks dashboard" or "quest dashboard", then "full" or a task id in
any combination, open the board in ONE call to `mcp__opum-tasks__dashboard` (`full`,
`task`). This is a spoken request, not a CLI command. Any other request goes to the
`opum-tasks` CLI. Where the tool is unavailable (Claude Code older than 2.1.287, a
`claude -p` run, or mods off), say the pane is unavailable here and answer from the CLI
instead.

Drive tracker state through `opum-tasks`, never by editing `.opum/tasks/` (or an older
`.quest/`) by hand.

Coming from Backlog.md? The `migrate-from-backlog` skill drives
`opum-tasks migration backlog preview`, apply, status and rollback.

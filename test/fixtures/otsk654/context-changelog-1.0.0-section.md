## [Unreleased]

## [1.0.0] - 2026-12-11

1.0.0 begins the version line that continues from `lore` 0.15.1. The pre-1.0 history follows in full below, under a heading naming the old product, because the version line continues (DEC-317 Q7). The `lore` command remains available through the `@opum-ai/lore` alias package, and the package itself still ships as `@opum-ai/context` with the `opum-context` executable.

### Changed

- **The `context` and `tasks` verbs are renamed `pack` and `rollup`** (OCTX-827, DEC-317 Q10). `lore pack <id>` compiles a token-budgeted context pack and `lore rollup <id>` shows a concept's live task rollup; behaviour, flags and output are unchanged. The output envelope kinds (`context.export`, `tasks.rollup`) and the managed `lore:tasks` block name are machine contract and are NOT renamed. `lore agent context` is a different command and is unchanged. The old verbs are no longer accepted by the module; the `lore` alias will keep them behind its legacy marker for the alias window (DEC-317 (a6) Q1, later PR).

- **A workspace's projection root is now `.opum/context/cache/workspaces/1/<workspaceKey>/`** (OCTX-833, DEC-317 Q3). The frozen storage contract and the three documents that state it (the local-workspace identity spec, the indexing design note and the architecture reference) name the new layout's path; a not-yet-migrated workspace keeps its projections under `.lore/`, and the real cache path is resolved per repository at use. No command output and no machine-readable envelope carries the value, so this changes the description and the pinned docs, not the on-disk behaviour.

- **`lore agents` detects and updates the lore marketplace plugin under either id, `opum-context@opum` or `opum-lore@opum`** (OCTX-843). The report names one id: the first ENABLED id in `[opum-context@opum, opum-lore@opum]`, falling back to the first id with any row only when none is enabled; the report's `id` and every command in its `remedy` — install, enable, update — name that id. A fresh-install remedy now names `opum-context@opum`.

### Fixed

- **A killed `bin/lore.cjs` no longer leaves the native binary, or what it spawned, running, on darwin and linux (OCTX-799, DEC-282 (a2) item 2, (a20), (a21))**
  The wrapper now keeps the write end of a pipe whose read end is the native's fd 3. When the wrapper dies by any signal, `SIGKILL` included, or a caller's group-wide `SIGKILL` reaches only the wrapper, the native reads EOF, freezes its descendants (`SIGSTOP`, repeated until the walk is stable), `SIGKILL`s them, its own group when it owns one, and itself. The descendant walk runs in both modes, so the plugin installer's `detached` children (`gh`, `claude`) are reached too. It is armed only through `OPUM_CONTEXT_LIFELINE="<wrapper pid>:<own|shared>"` matched against the native's launch parent, so a nested run or a variable a person set never arms it. A normal run is unchanged (argv, stdio, exit status). **Stated residual on win32:** the lifeline is not armed (no process groups, no `killpg`), so a native process can outlive a wrapper that is killed; the post-1.0.0 win32 task (OCTX-842) measures before it builds, and no `taskkill` remedy is stated because none has been measured. Also not covered: pid reuse between the descendant walk and the signal, a double-forked daemon reparented to pid 1 in shared mode, and a process spawned at import time before the lifeline arms.


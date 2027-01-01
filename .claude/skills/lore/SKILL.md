---
name: lore
description: "Author, retrieve, and maintain OKF documentation with the Opum Context CLI, including explicit multi-repository workspaces. Use whenever reading, writing, linking, moving, querying, or checking docs, so Story/Task coupling, managed blocks, provenance, and cross-links stay coherent. Run `opum-context instructions` for the canonical agent loop and `opum-context instructions <topic>` for just-in-time detail."
---

# Opum Context — OKF documentation CLI

If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.

**Opum Context** (`opum-context`) is this repo's documentation engine: a deterministic, CLI-first tool (no LLM dependency)
for authoring, retrieving, and maintaining the OKF bundle under `docs/`. This skill is a thin pointer —
**`opum-context instructions` is the source of truth for how to drive Opum Context.**

## When to use it

Reach for `opum-context` — not a plain editor or `grep` — whenever you read, write, link, move, retrieve,
or verify docs in an Opum Context-managed bundle or an explicitly selected workspace, so Story <-> Task
coupling, managed blocks, provenance, and cross-links stay coherent.

`opum-context link`, `opum-context unlink`, `opum-context rename`, and `opum-context sync` commit tracker files only when the
configured tracker is Backlog; Quest and Jira keep their own storage. Jira support ends with Opum Context 1.1.0. Opum Tasks is the tracker from then on. Check the repository's own
instructions (its CLAUDE.md or AGENTS.md) for any commit-authority rule before running them.

## Find and read docs: query, then read

To answer a question from the docs, search before you browse — do not start from
`docs/index.md` or `grep`:

1. `opum-context query "<a few words from the question>" --limit 5` — full-text search over every concept.
2. `opum-context read <id>` — the best hit exactly as authored, with no budget.
3. `opum-context pack <id> --max-tokens <n>` — only when you need the neighbors too. `--max-tokens` is a
   hard ceiling: if the concept's own body does not fit, the body is dropped rather than exceeding
   the budget, so use `opum-context read` for the body.

`opum-context instructions retrieval` has the detail.

## Start here

Run `opum-context instructions` for the canonical agent loop and the topic index, then pull just-in-time
detail with `opum-context instructions <topic>`:

- `retrieval`   Find and read docs in one repository (`opum-context query` -> `opum-context read`)
- `linking`     Story <-> Task coupling (`opum-context link` / `opum-context unlink`)
- `sync`        Reconciling status and managed blocks (`opum-context sync`)
- `check`       The CI gate: types, drift, links, anchors, portability (`opum-context check`)
- `validation`  Per-file OKF/schema conformance (`opum-context validate`)
- `types`       Discovering the active type vocabulary (`opum-context types`, LCLI-537)
- `workspace`   Multi-repository projection and bounded retrieval (`--workspace`)
- `agents`      Which agent bridge opum-context agents checks or writes (`opum-context agents`, LCLI-437)

## Commands

- `backlog`       Adopt Backlog knowledge records through a digest-guarded migration lifecycle
- `init`          Scaffold an OKF bundle; a bare TTY run also wizards the agent bridge/scaffolds/tracker setup
- `migrate`       Move a repository's legacy data directory to the current one, rewriting every $schema path and managed instruction block
- `new`           Scaffold a typed concept from a template (rejects an unknown type under strict_types)
- `validate`      Check concept files against OKF + the Opum Context profile (per-file); strict_types escalates an unknown type
- `check`         Validate links/anchors + reconciliation/committed-schema drift across the bundle (CI gate); strict_types escalates an unknown type
- `replace`       Find-and-replace across the bundle, skipping managed regions
- `rename`        Move a concept and repoint every inbound link + ref
- `supersede`     Mark a concept superseded by another, wiring both ways
- `link`          Add task ids to a concept's tasks: + the doc: back-ref, or a decision id to its decisions:
- `unlink`        Remove task ids from a concept's tasks: + the doc: back-ref
- `sync`          Reconcile status + managed task blocks, regen index/log; commits tracker files on the Backlog backend only
- `rollup`        Show the live status rollup for a concept's linked tasks
- `orphans`       Report tasks with no owning doc + docs whose linked task vanished
- `schema`        Export the profile's editor JSON schemas (the fix for `opum-context check`'s schema-drift; commit the result)
- `types`         Print the active profile's declared type vocabulary — fields, requiredness, sections
- `scaffold`      Generate a downstream docs consumer's config additively, rewriting nothing
- `graph`         Emit the bundle's cross-link graph as json or dot
- `path`          Find bounded paths across exact authored concept and task edges
- `impact`        Expand bounded impact across exact authored concept and task edges
- `cache`         Clear this checkout's read-only Opum Context cache, which an outside recursive delete cannot remove
- `snapshot`      Explicitly retain, list, or delete bounded projection snapshots
- `changed`       Compare two retained snapshots with bounded authored-fact deltas
- `provenance`    Trace one retained concept, task, or edge to exact source evidence
- `explorer`      Build a deterministic self-contained local graph explorer
- `export`        Emit a deterministic, consumer-neutral OKF projection as JSONL
- `query`         Full-text search the bundle with frontmatter filters
- `pack`          Assemble a concept + neighbor summaries within a token budget
- `read`          Read one concept exactly as authored, with no budget and no assembly
- `agent`         List context profiles or compile bounded task-scoped evidence
- `instructions`  Print task-scoped agent guidance on demand
- `agents`        Regenerate the agent bridges (SKILL.md + the CLAUDE.md/AGENTS.md nudge)
- `help`          Show help, or the machine-readable command manifest under --json

## Machine contract

Every command supports `--json` (the `{schemaVersion, kind, data}` envelope) and `--plain`
(ANSI-free, auto-selected off a TTY). Branch on the semantic exit code, never on prose:
`0` ok · `2` usage · `3` not_found · `4` denied · `5` conflict · `6` validation/drift · `7` indeterminate (cannot judge from here; never auto-repair).

## Read the evidence, not the status label

A document's `status: stable`, a `verified` attribution, or a Done task record what
happened to the record — not whether what it asserts is still true. `status` names a
lifecycle stage; an attribution names who touched it. Neither substitutes for checking
the claim's own evidence before relying on it.

## Optional task-scoped context

When native Claude Code instructions name a committed Opum Context profile, use this stable opt-in line:

> Opum Context profile: `<name>`. Before working, run `opum-context agent context <name> --task "<assigned task>"`
> and ground decisions in the returned source IDs.

A profile pack selects only among the sources its profile lists, so a question outside the profile
still needs `opum-context query`. Opum Context supplies evidence only. It does not create or patch native agents,
prompts, tools, models, permissions, or execution settings.

<!-- Generated by `opum-context agents`; do not hand-edit. Re-run `opum-context agents --force` to refresh. -->

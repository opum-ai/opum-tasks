---
# yaml-language-server: $schema=../../.lore/schemas/runbook.schema.json
type: Runbook
title: First-publication stubs for the opum-tasks npm names
tags:
  - npm
  - release
  - first-publication
  - stubs
summary: Reserve seven opum-tasks npm names at 0.0.0 so the first 1.0.0 promotion records a plain prior latest (DEC-325 option A).
timestamp: 2026-12-09T03:04:44.898Z
---

# First-publication stubs for the opum-tasks npm names

## Purpose

Give the first `1.0.0` promotion of `@opum-ai/tasks` a plain prior `latest` to
record. A package's **first** publish sets `latest` whatever dist-tag is used,
so staging `1.0.0-rc.N` onto a name with no prior release would leave an rc on
`latest`; `scripts/promote-release.mjs` then refuses it, because a promotion
records a plain `X.Y.Z` prior. Publishing `0.0.0` first leaves `latest` on a
plain release, and the existing promotion path needs no change.

This runbook prepares the operator's sitting (DEC-325 option A, accepted by the
operator). It is executed by the operator first-party on 18 December.
**Publishing is tier 3**: no agent runs these commands, no agent logs in to npm,
and no credential leaves the operator's own session.

`@opum-ai/quest` already holds a plain `latest` and is not stubbed.
`@opum-ai/context` belongs to opum-context and is not in this runbook.

## Prerequisites

- A clean checkout of `origin/dev` containing this runbook and
  `release/first-publication/stubs/` (OTSK-605).
- The operator's own npm login as a member of the `@opum-ai` scope. Do not
  hand an agent a token; the login is the operator's.
- Node and npm. The hashes below were measured with **node v24.22.2 and npm
  12.2.1**; the pack script checks reproducibility itself.

## Scope: one confirmed name, six pending

DEC-325 names the root launcher. The six platform names are mechanically
required by the same refusal — `RELEASE_PACKAGES` in `scripts/promote-release.mjs`
covers all seven new names and requires a plain prior on each — but DEC-325 does
not name them. Their publish and deprecate lines are marked **pending opum-doc
confirmation (DEC-325 scope)**. Do not run those six until that confirmation is
relayed.

## Steps

### 1. Pack and verify the tarballs

From the repository root, pack into a directory outside the repository (tarballs
are build artefacts and are never committed):

```
node scripts/pack-first-publication-stubs.mjs --out <tarball-dir>
```

The script packs every stub **twice**, refuses if the two tarballs differ, and
compares its own hash against the integrity npm reports. Before packing it
refuses a stub that declares `dependencies`, `optionalDependencies` or any
`scripts` key, and it refuses a tarball whose file list is not exactly
`package.json`, `README.md` and — for the launcher — `bin/opum-tasks.cjs`, so a
lifecycle hook or a stray file cannot ride the reservation. It prints each
tarball's path, its `sha512` integrity and the exact commands below.

Each tarball must match the recorded hash before anything is published:

| package | sha512 integrity | state |
| --- | --- | --- |
| `@opum-ai/tasks-darwin-arm64` | `sha512-7bkENC5ZNehRGySIrzDlDM+VvPkWygz+jvtaMBGUGguK4M+uMb+HAALiy6AZuBovg7AswUMmpKNrzzISnJ7bPw==` | pending opum-doc confirmation (DEC-325 scope) |
| `@opum-ai/tasks-darwin-x64` | `sha512-0j5C3E31bYsgoDA+Z4s5+VCtiBGGbrGJwOswd6aZbDVfxPY1w64Cw+FS5ojUU7t8WHfau2gDsl3OD0PgYAlYUA==` | pending opum-doc confirmation (DEC-325 scope) |
| `@opum-ai/tasks-linux-arm64` | `sha512-2wX6scVaRMrFsJSuysWhKVSK4tFl7cdM6pNTVwEe2/OJAwpMr4ejwO6T7dX7nraBP8xZV/Zzy4SbcUm/R+4JgA==` | pending opum-doc confirmation (DEC-325 scope) |
| `@opum-ai/tasks-linux-x64` | `sha512-Ja2bgYeJQQx7zImg7VKWMwL9J3q58apk/wZOj4Pr8yy5dySyS2D8BEeDJluJi4VtgidydXm50CA/clmGJzJDlw==` | pending opum-doc confirmation (DEC-325 scope) |
| `@opum-ai/tasks-win32-arm64` | `sha512-tMxpH6ah1iv56RliS9VDMTLl0bxQudbiSFjJCwl7st5NuJoxcBt0ejdDKbF5BAdelQSjhokmnjfIuz49T8wEOQ==` | pending opum-doc confirmation (DEC-325 scope) |
| `@opum-ai/tasks-win32-x64` | `sha512-IPk5YGUqm1tn/R5TAjEOBJnPeA3Pzq7MYq4HEebCzfklV0QxHWg1TO4xgAB8HXg+2REqITBSibJUMZPKoZmNXw==` | pending opum-doc confirmation (DEC-325 scope) |
| `@opum-ai/tasks` | `sha512-3di+IiUb1r0im9Va+ozKmTl4CB09muNTpOy/0V2nJKRjQhVnt46Dfo6Z6tWrYtdz60AK2fq777ToTr2EbudKmQ==` | confirmed by DEC-325 |

A hash that differs from this table means the tarball is not the artefact this
runbook describes: **stop and report, do not publish.**

### 2. Log in

```
npm login
```

This is the operator's own credential step. If the account requires two-factor
authentication, add `--otp <code>` to each publish below.

### 3. Publish, platforms first, launcher last

Each publish is the same shape, with `--access public`, `--tag latest` and the
registry pinned to the one the release tooling reads:

```
npm publish <tarball-dir>/opum-ai-tasks-<platform>-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

Run it once per platform tarball — darwin-arm64, darwin-x64, linux-arm64,
linux-x64, win32-arm64, win32-x64 — then for the launcher:

```
npm publish <tarball-dir>/opum-ai-tasks-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

The six platform lines are **pending opum-doc confirmation (DEC-325 scope)**.
The launcher line is confirmed by DEC-325.

**After each publish, before running the next one**, compare the `integrity:`
line npm prints with the hash for that tarball in the table above. A mismatch
means the registry did not receive the bytes this runbook describes: stop,
publish nothing further, and report.

### 4. Deprecate each reserved version

The deprecation text is the notice the launcher prints:

```
npm deprecate @opum-ai/tasks@0.0.0 'not released yet; install @opum-ai/quest' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

and, for each platform name (pending opum-doc confirmation (DEC-325 scope)):

```
npm deprecate @opum-ai/tasks-<platform>@0.0.0 'not released yet; not installable on its own - install @opum-ai/quest' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

### 5. Verify anonymously that the published bytes are the reviewed bytes

Every name must read `latest` on `0.0.0`:

```
curl -fsS 'https://registry.npmjs.org/-/package/@opum-ai%2ftasks/dist-tags'
```

Expected: `{"latest":"0.0.0"}`. Repeat for each platform name.

Then read back the published integrity of each reserved version and compare it
with the recorded hash:

```
npm view @opum-ai/tasks@0.0.0 dist.integrity --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

Run it for all seven names. Each output must equal the `sha512` in the table
above. Then confirm the deprecation text is visible:

```
npm view @opum-ai/tasks@0.0.0 deprecated
```

Record, on OTSK-605, each name's `dist-tags` read, its `dist.integrity` match
and its `deprecated` text. Only then is the reservation complete.

## What this does not do

- It does not change promotion code. `scripts/promote-release.mjs` records the
  `0.0.0` prior exactly as DEC-325 says; OTSK-598 stays open as the 28 December
  verification that the first `1.0.0` promotion succeeds with it.
- It does not unpublish anything. A registry name, once reserved, stays
  reserved; withdrawing a reservation is a new decision, not a rollback step.

## Rollback

There is none at this layer, by design. The stubs are cheap and permanent
history entries; the irreversible action is the publish itself, which is why it
sits in the operator's sitting. If a name was reserved with the wrong bytes,
report it rather than unpublishing: npm's unpublish window and the scope's
history make removal a new decision (tier 3), not a runbook step.

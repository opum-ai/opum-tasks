# First-publication reservation stubs

Seven `0.0.0` packages that reserve the opum-tasks npm names before the first
`1.0.0` release candidate is staged (OTSK-605, DEC-325 option A). A package's
first publish sets `latest` whatever dist-tag is used, so without a prior
release the promotion tool refuses the rc as a prerelease prior, or leaves the
rc on `latest` for a held launch.

| directory | package name |
| --- | --- |
| `tasks/` | `@opum-ai/tasks` (launcher; bin prints the reservation notice and exits 1) |
| `tasks-darwin-arm64/` | `@opum-ai/tasks-darwin-arm64` |
| `tasks-darwin-x64/` | `@opum-ai/tasks-darwin-x64` |
| `tasks-linux-arm64/` | `@opum-ai/tasks-linux-arm64` |
| `tasks-linux-x64/` | `@opum-ai/tasks-linux-x64` |
| `tasks-win32-arm64/` | `@opum-ai/tasks-win32-arm64` |
| `tasks-win32-x64/` | `@opum-ai/tasks-win32-x64` |

`@opum-ai/quest` already holds a plain `latest` and is not stubbed here.
`@opum-ai/context` belongs to opum-context.

Tarballs are build artefacts and are not committed. Pack them, verify their
hashes and print the exact operator commands with:

```
node scripts/pack-first-publication-stubs.mjs
```

The procedure the operator follows on 18 December is
[docs/runbooks/first-publication-stubs-for-the-opum-tasks-npm-names.md](../../../docs/runbooks/first-publication-stubs-for-the-opum-tasks-npm-names.md).

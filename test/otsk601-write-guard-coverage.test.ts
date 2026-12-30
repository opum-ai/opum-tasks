import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandManifest } from "../src/application/command-contract.ts";
import { isWriteCommand } from "../src/application/legacy-write-guard.ts";
import { runQuest } from "../src/cli/main.ts";

/**
 * OTSK-601 / DEC-317 Q3: the legacy-write guard runs when a command first asks
 * for its workspace (so a usage error exits 2 first), which makes it fail-open
 * for a writer that reaches its store another way. This is the check that keeps
 * it closed: every manifest writer, run with VALID arguments in a legacy-only
 * workspace, must exit 6 drift -- and with both directories present too.
 *
 * Table-driven from the manifest: a writer with no argv here fails the test
 * until one is added, so a new mutating command cannot ship uncovered.
 */

const ACTOR = [
  "--actor",
  "t",
  "--actor-kind",
  "delegated-agent",
  "--accountable-human",
  "h",
];

/** A real operations file: edit-batch reads it before it touches a store. */
const OPERATIONS = join(
  await realpath(await mkdtemp(join(tmpdir(), "otsk601-ops-"))),
  "ops.jsonl",
);
await writeFile(
  OPERATIONS,
  '{"reference":"T-1","operationId":"a","patch":{"title":"x"}}\n',
);

/** Valid arguments per manifest writer. The ids need not exist: a refusal comes
 * before any lookup, and a bypass shows as a different exit code. */
const VALID: Record<string, readonly string[]> = {
  "task create": ["task", "create", "t", ...ACTOR],
  "task edit": ["task", "edit", "T-1", "--title", "x", ...ACTOR],
  "task edit-batch": ["task", "edit-batch", "--file", OPERATIONS, ...ACTOR],
  "task pause": ["task", "pause", "T-1", ...ACTOR],
  "task start": ["task", "start", "T-1", ...ACTOR],
  "task complete": ["task", "complete", "T-1", ...ACTOR],
  "task archive": ["task", "archive", "T-1", ...ACTOR],
  "task demote": ["task", "demote", "T-1", "--to", "draft", ...ACTOR],
  "task close": ["task", "close", "T-1", "--resolution", "wont-do", ...ACTOR],
  "task block": [
    "task",
    "block",
    "T-1",
    "--question",
    "Q-1",
    "--reason",
    "x",
    ...ACTOR,
  ],
  "task unblock": [
    "task",
    "unblock",
    "T-1",
    "--question",
    "Q-1",
    "--reason",
    "x",
    ...ACTOR,
  ],
  "draft create": ["draft", "create", "t", ...ACTOR],
  "draft promote": ["draft", "promote", "D-1", ...ACTOR],
  "draft archive": ["draft", "archive", "D-1", ...ACTOR],
  "draft edit": ["draft", "edit", "D-1", "--title", "x", ...ACTOR],
  "draft restore": ["draft", "restore", "D-1", ...ACTOR],
  "milestone create": ["milestone", "create", "t", ...ACTOR],
  "milestone edit": ["milestone", "edit", "M-1", "--title", "x", ...ACTOR],
  "milestone delete": ["milestone", "delete", "M-1", ...ACTOR],
  "milestone archive": ["milestone", "archive", "M-1", ...ACTOR],
  "decision create": ["decision", "create", "t", ...ACTOR],
  "decision edit": ["decision", "edit", "DEC-1", "--context", "x", ...ACTOR],
  "decision delete": ["decision", "delete", "DEC-1", ...ACTOR],
  "question ask": ["question", "ask", "--title", "why", ...ACTOR],
  "question answer": [
    "question",
    "answer",
    "Q-1",
    "--text",
    "x",
    "--actor",
    "h",
    "--actor-kind",
    "human",
  ],
  "question withdraw": [
    "question",
    "withdraw",
    "Q-1",
    "--reason",
    "x",
    ...ACTOR,
  ],
  "migration backlog apply": ["migration", "backlog", "apply", ...ACTOR],
  "migration backlog rollback": ["migration", "backlog", "rollback", ...ACTOR],
  cleanup: ["cleanup", "--confirm", ...ACTOR],
};

const EXEMPT = new Set(["init", "init --reconfigure", "agents", "migrate"]);

const writers: string[] = commandManifest.commands
  .filter((entry) => entry.mutates && !EXEMPT.has(entry.name))
  .map((entry) => entry.name);

async function workspace(layout: { legacy?: boolean; next?: boolean }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "otsk601-wg-")));
  if (layout.legacy)
    await mkdir(join(root, ".quest", "tasks"), { recursive: true });
  if (layout.next)
    await mkdir(join(root, ".opum", "tasks", "tasks"), { recursive: true });
  return root;
}

test("every manifest writer has valid arguments in this table, and each is classified as a write", () => {
  expect(writers.filter((name) => VALID[name] === undefined)).toEqual([]);
  expect(Object.keys(VALID).filter((name) => !writers.includes(name))).toEqual(
    [],
  );
  expect(writers.length).toBeGreaterThan(20);
  for (const name of writers)
    expect(isWriteCommand(VALID[name] as readonly string[]), name).toBe(true);
});

for (const [label, layout] of [
  ["legacy-only", { legacy: true }],
  ["both present", { legacy: true, next: true }],
] as const) {
  test(`every manifest writer refuses with exit 6 drift in a ${label} workspace`, async () => {
    const root = await workspace(layout);
    const previous = process.env.OPUM_TASKS_TASK_STORE;
    process.env.OPUM_TASKS_TASK_STORE = root;
    try {
      const bypassed: string[] = [];
      for (const name of writers) {
        const result = await runQuest(
          VALID[name] as readonly string[],
          false,
          false,
        );
        const error = result.stderr.startsWith("{")
          ? JSON.parse(result.stderr)
          : {};
        if (result.exitCode !== 6 || error.error_type !== "drift")
          bypassed.push(
            `${name}: exit ${result.exitCode} ${error.error_type ?? ""} ${String(error.message ?? "").slice(0, 80)}`,
          );
      }
      expect(bypassed).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.OPUM_TASKS_TASK_STORE;
      else process.env.OPUM_TASKS_TASK_STORE = previous;
    }
  });
}

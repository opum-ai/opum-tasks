import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDecidedAt } from "../src/application/planning/decided-at.ts";
import { runCommand } from "./helpers/spawn.ts";

/** OTSK-762: `decidedAt`, when a decision was made. */

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const HUMAN = ["--actor", "person-1", "--actor-kind", "human"] as const;
const OLD = "2020-05-01T10:00:00.000Z";
const NOW = new Date("2026-12-29T15:00:00.000Z");

type Stored = { id: string; decidedAt?: string; madeUp?: string };

function run(root: string, args: readonly string[]) {
  const reads = ["list", "view"].includes(args[1] ?? "") || args[0] === "init";
  return runCommand(
    [process.execPath, MAIN, ...args, ...(reads ? [] : HUMAN), "--json"],
    { cwd: root },
  );
}

function ok(root: string, ...args: string[]) {
  const result = run(root, args);
  expect({ args, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
    args,
    exitCode: 0,
    stderr: expect.any(String),
  });
  return JSON.parse(result.stdout).data;
}

const planningFile = (root: string) =>
  join(root, ".opum", "tasks", "planning.json");
const stored = async (root: string) =>
  JSON.parse(await readFile(planningFile(root), "utf8")).decisions as Stored[];

async function inWorkspace(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "otsk762-"));
  try {
    await Bun.spawn(["git", "init", "-q"], { cwd: root }).exited;
    ok(root, "init", "--task-id-prefix", "WF");
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Writes `decidedAt` (or removes it) behind the CLI's back. */
async function setStored(
  root: string,
  id: string,
  change: Partial<Stored> | "undated",
) {
  const document = JSON.parse(await readFile(planningFile(root), "utf8"));
  const entry = document.decisions.find((item: Stored) => item.id === id);
  if (change === "undated") delete entry.decidedAt;
  else Object.assign(entry, change);
  await writeFile(planningFile(root), `${JSON.stringify(document)}\n`);
}

const between = (value: string | undefined, start: number) => {
  expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  expect(Date.parse(value as string)).toBeGreaterThanOrEqual(start);
  expect(Date.parse(value as string)).toBeLessThanOrEqual(Date.now());
};

test("AC1: accepting dates a decision, at create or later", () =>
  inWorkspace(async (root) => {
    const start = Date.now();
    const proposed = ok(root, "decision", "create", "one");
    expect(proposed).not.toHaveProperty("decidedAt");
    const accepted = ok(
      root,
      "decision",
      "edit",
      "DEC-1",
      "--status",
      "accepted",
    );
    between(accepted.decidedAt, start);
    const atOnce = ok(
      root,
      "decision",
      "create",
      "two",
      "--status",
      "accepted",
    );
    between(atOnce.decidedAt, start);
    // Shown by both reads, and stored.
    expect(ok(root, "decision", "view", "DEC-1").decidedAt).toBe(
      accepted.decidedAt,
    );
    expect(
      ok(root, "decision", "list").map((item: Stored) => item.decidedAt),
    ).toEqual([accepted.decidedAt, atOnce.decidedAt]);
    expect((await stored(root))[1]?.decidedAt).toBe(atOnce.decidedAt);
  }));

test("AC2: the first date stays through later edits, and --decided-at replaces it", () =>
  inWorkspace(async (root) => {
    ok(
      root,
      "decision",
      "create",
      "one",
      "--status",
      "accepted",
      "--decided-at",
      "2020-05-01T12:00:00+02:00",
    );
    for (const change of [
      ["--title", "new text"],
      ["--status", "accepted"],
      ["--status", "superseded"],
      ["--status", "accepted"],
      ["--status", "proposed"],
      ["--status", "accepted"],
    ])
      expect(ok(root, "decision", "edit", "DEC-1", ...change).decidedAt).toBe(
        OLD,
      );
    expect(
      ok(root, "decision", "edit", "DEC-1", "--decided-at", "2021-01-01T00:00Z")
        .decidedAt,
    ).toBe("2021-01-01T00:00:00.000Z");
  }));

test("AC3: an older accepted or superseded decision is not dated by a later write", () =>
  inWorkspace(async (root) => {
    ok(root, "decision", "create", "one", "--status", "accepted");
    await setStored(root, "DEC-1", "undated");
    for (const change of [
      ["--title", "new text"],
      ["--status", "accepted"],
      ["--status", "superseded"],
      ["--status", "accepted"],
    ])
      expect(
        ok(root, "decision", "edit", "DEC-1", ...change),
      ).not.toHaveProperty("decidedAt");
    // Entered afterwards, also on a superseded one.
    ok(root, "decision", "edit", "DEC-1", "--status", "superseded");
    expect(
      ok(root, "decision", "edit", "DEC-1", "--decided-at", OLD).decidedAt,
    ).toBe(OLD);
  }));

test("AC4: a refused --decided-at writes nothing: exit 2 for the value, exit 6 for the status", () =>
  inWorkspace(async (root) => {
    ok(root, "decision", "create", "one");
    const before = await readFile(planningFile(root), "utf8");
    const refused = (args: string[], exitCode: number) => {
      const result = run(root, args);
      expect({ args, exitCode: result.exitCode }).toEqual({ args, exitCode });
      expect(result.stderr).toContain("Nothing was written");
    };
    for (const value of [
      "2999-01-01T00:00:00Z",
      "2020-05-01",
      "2020-02-30T10:00:00Z",
      "yesterday",
      "",
    ]) {
      refused(
        [
          "decision",
          "create",
          "x",
          "--status",
          "accepted",
          "--decided-at",
          value,
        ],
        2,
      );
      refused(
        [
          "decision",
          "edit",
          "DEC-1",
          "--status",
          "accepted",
          "--decided-at",
          value,
        ],
        2,
      );
    }
    refused(["decision", "create", "x", "--decided-at", OLD], 6);
    refused(
      ["decision", "create", "x", "--status", "rejected", "--decided-at", OLD],
      6,
    );
    refused(["decision", "edit", "DEC-1", "--decided-at", OLD], 6);
    refused(
      [
        "decision",
        "edit",
        "DEC-1",
        "--status",
        "withdrawn",
        "--decided-at",
        OLD,
      ],
      6,
    );
    refused(["milestone", "create", "m", "--decided-at", OLD], 2);
    expect(await readFile(planningFile(root), "utf8")).toBe(before);
    // No id was used up by the refusals.
    expect(ok(root, "decision", "create", "two").id).toBe("DEC-2");
    // The status the command leaves counts, not the stored one.
    expect(
      ok(
        root,
        "decision",
        "edit",
        "DEC-1",
        "--status",
        "accepted",
        "--decided-at",
        OLD,
      ).decidedAt,
    ).toBe(OLD);
  }));

test("AC5: the exact present is allowed, one second later is not; another offset is stored in UTC", () => {
  expect(readDecidedAt("2026-12-29T15:00:00Z", NOW)).toEqual({
    at: NOW.toISOString(),
  });
  expect(readDecidedAt("2026-12-29T15:00:01Z", NOW)).toEqual({
    problem: "future",
  });
  expect(readDecidedAt("2026-12-29T17:00:00+02:00", NOW)).toEqual({
    at: NOW.toISOString(),
  });
  // A longer fraction is cut to milliseconds.
  expect(readDecidedAt("2026-12-29T09:29:59.123456-05:30", NOW)).toEqual({
    at: "2026-12-29T14:59:59.123Z",
  });
  for (const value of [
    "2026-12-29T15:00:00",
    "2026-12-29 15:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-12-29T24:00:00Z",
    "2026-12-29T15:00:00+24:00",
    "2026-12-29T15:00:00+02:60",
    "2026-12-29T15:00:00+0200",
    // Year 0000 minus its offset lands before year 0: not storable.
    "0000-01-01T00:00:00+01:00",
  ])
    expect([value, readDecidedAt(value, NOW)]).toEqual([
      value,
      { problem: "unreadable" },
    ]);
});

test(
  "AC6: this version keeps every date, and a field beside it, through the measured writes",
  () =>
    inWorkspace(async (root) => {
      ok(root, "milestone", "create", "one");
      ok(root, "milestone", "create", "two");
      for (const title of ["a", "b", "c"]) ok(root, "task", "create", title);
      ok(root, "task", "edit", "WF-3", "--milestone", "M-1");
      for (const title of ["one", "two", "three"])
        ok(root, "decision", "create", title);
      ok(
        root,
        "question",
        "ask",
        "--title",
        "q",
        "--option",
        "A=y:d",
        "--option",
        "B=n:d",
        "--recommend",
        "A",
      );
      for (const id of ["DEC-1", "DEC-3"])
        await setStored(root, id, { decidedAt: OLD, madeUp: "stays" });
      const writes = [
        ["decision", "edit", "DEC-1", "--title", "x"],
        ["decision", "edit", "DEC-1", "--status", "superseded"],
        ["decision", "edit", "DEC-2", "--title", "x"],
        ["decision", "edit", "DEC-2", "--status", "accepted"],
        ["decision", "create", "n"],
        [
          "decision",
          "create",
          "n",
          "--status",
          "accepted",
          "--supersedes",
          "DEC-1",
        ],
        ["decision", "delete", "DEC-2"],
        ["milestone", "create", "n"],
        ["milestone", "archive", "M-1"],
        ["milestone", "edit", "M-1", "--title", "x"],
        ["milestone", "edit", "M-1", "--add-task", "WF-2"],
        ["milestone", "delete", "M-2"],
        ["question", "answer", "Q-1", "--choice", "A"],
        ["task", "create", "n"],
        ["task", "edit", "WF-1", "--title", "x"],
        ["task", "start", "WF-1"],
        ["task", "create", "n", "--milestone", "M-1"],
        ["task", "edit", "WF-1", "--milestone", "M-1"],
        ["task", "edit", "WF-3", "--clear-milestone"],
        ["draft", "create", "n"],
        ["init", "--reconfigure", "--name", "n"],
      ];
      for (const args of writes) {
        const copy = `${root}-copy`;
        await rm(copy, { recursive: true, force: true });
        await cp(root, copy, { recursive: true });
        ok(copy, ...args);
        const dated = (await stored(copy)).filter((item) => item.madeUp);
        expect({
          args,
          dates: dated.map((item) => [item.id, item.decidedAt, item.madeUp]),
        }).toEqual({
          args,
          dates: [
            ["DEC-1", OLD, "stays"],
            ["DEC-3", OLD, "stays"],
          ],
        });
      }
      await rm(`${root}-copy`, { recursive: true, force: true });
    }),
  60_000,
);

test("AC6: the help of both write commands says who needs 1.0.2 or newer", () => {
  for (const command of ["create", "edit"]) {
    const help = runCommand([
      process.execPath,
      MAIN,
      "help",
      "decision",
      command,
    ]);
    expect(help.stdout).toContain(
      "Everybody who writes to the project needs Opum Tasks 1.0.2 or newer",
    );
  }
  const editHelp = runCommand([
    process.execPath,
    MAIN,
    "help",
    "decision",
    "edit",
  ]);
  expect(editHelp.stdout).toContain(
    "was superseded and never had a date stays without one",
  );
});

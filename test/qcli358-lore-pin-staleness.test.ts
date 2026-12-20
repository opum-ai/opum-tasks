import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  compareVersions,
  evaluate,
  GATE_WORKFLOW,
  ISSUE_LABEL,
  issueBody,
  issueTitle,
  readContextDevHead,
  readPin,
  readSourceRef,
  readSourceStatus,
  schemaDifferences,
  SOURCE_REPOSITORY,
  syncIssue,
} from "../scripts/lore-pin-staleness.mjs";

/**
 * QCLI-358, opum-doc ADR
 * detect-a-stale-lore-pin-without-touching-a-required-ci-context. The unit
 * half: every network edge (npm, gh) is injected, so these run offline.
 * The real-lore measurements (current, behind, behind and schema-changing)
 * are recorded on the task, because they need the registry.
 */

const REPO = join(import.meta.dir, "..");
const read = (path: string) => readFile(join(REPO, path), "utf8");

const schemas = (entries: Record<string, string>) =>
  new Map(Object.entries(entries));

test("the pin is read from the gate workflow, exactly one, plain X.Y.Z", async () => {
  expect(readPin(await read(GATE_WORKFLOW))).toMatch(/^\d+\.\d+\.\d+$/);
  expect(() => readPin("run: echo nothing pinned")).toThrow(/found 0/);
  expect(() =>
    readPin(
      "npm install -g @opum-ai/lore@0.9.3\nnpm install -g @opum-ai/lore@0.11.0",
    ),
  ).toThrow(/found 2/);
  expect(() => readPin("npm install -g @opum-ai/lore@0.12.0-rc.1")).toThrow(
    /not X.Y.Z/,
  );
});

test("versions compare numerically, not lexically", () => {
  expect(compareVersions("0.9.3", "0.11.0")).toBeLessThan(0);
  expect(compareVersions("0.11.0", "0.9.3")).toBeGreaterThan(0);
  expect(compareVersions("0.11.0", "0.11.0")).toBe(0);
});

test("current stays quiet: no schemas are exported and the verdict is current", async () => {
  let exports = 0;
  const schemasAt = async () => {
    exports++;
    return schemas({});
  };
  for (const [pin, newest] of [
    ["0.11.0", "0.11.0"],
    ["0.12.0", "0.11.0"],
  ])
    expect(await evaluate({ pin, newest, schemasAt })).toEqual({
      state: "current",
      pin,
      newest,
    });
  expect(exports).toBe(0);
});

test("behind is told apart from behind AND schema-changing", async () => {
  const same = await evaluate({
    pin: "0.9.2",
    newest: "0.9.3",
    schemasAt: async () => schemas({ "adr.schema.json": "{}" }),
  });
  expect(same).toMatchObject({ state: "behind", schemaChanging: false });

  const changed = await evaluate({
    pin: "0.9.3",
    newest: "0.11.0",
    schemasAt: async (version: string) =>
      version === "0.11.0"
        ? schemas({ "adr.schema.json": "{new}", "constants.schema.json": "{}" })
        : schemas({ "adr.schema.json": "{old}" }),
  });
  expect(changed).toMatchObject({
    state: "behind",
    schemaChanging: true,
    differences: ["adr.schema.json", "constants.schema.json"],
    schemasRead: { "0.9.3": 1, "0.11.0": 2 },
  });
  // Only the schema-changing case asks for the two-step bump.
  expect(issueBody(changed)).toContain("Regenerate the schemas");
  expect(issueBody(same)).not.toContain("Regenerate the schemas");
});

test("a removed schema counts as a difference", () => {
  expect(
    schemaDifferences(
      schemas({ "a.json": "1", "b.json": "2" }),
      schemas({ "a.json": "1" }),
    ),
  ).toEqual(["b.json"]);
});

/** A fake gh: answers `issue list` with `open`, records every call. */
function fakeGh(open: { number: number; title: string }[]) {
  const calls: string[][] = [];
  const run = async (command: string, args: readonly string[]) => {
    expect(command).toBe("gh");
    calls.push([...args]);
    return {
      stdout:
        args[0] === "issue" && args[1] === "list" ? JSON.stringify(open) : "",
      stderr: "",
    };
  };
  return { run, calls };
}

const behind = {
  state: "behind",
  pin: "0.9.3",
  newest: "0.11.0",
  schemaChanging: true,
  differences: ["adr.schema.json"],
  schemasRead: { "0.9.3": 8, "0.11.0": 10 },
} as const;

test("behind with nothing open opens ONE labelled issue", async () => {
  const gh = fakeGh([]);
  expect(await syncIssue(behind, gh)).toBe("opened a new issue");
  const created = gh.calls.filter(([a, b]) => a === "issue" && b === "create");
  expect(created).toHaveLength(1);
  expect(created[0]).toContain(ISSUE_LABEL);
});

test("behind with one open updates it in place, and closes duplicates", async () => {
  const gh = fakeGh([
    { number: 7, title: "lore pin is behind: 0.9.3 -> 0.10.0" },
    { number: 9, title: "stray" },
  ]);
  expect(await syncIssue(behind, gh)).toBe("updated #7, closed 1 duplicate(s)");
  expect(gh.calls.some(([a, b]) => a === "issue" && b === "create")).toBe(
    false,
  );
  expect(gh.calls).toContainEqual(expect.arrayContaining(["edit", "7"]));
  expect(gh.calls).toContainEqual(expect.arrayContaining(["close", "9"]));
});

test("current closes an open issue, and does nothing when none is open", async () => {
  const current = {
    state: "current",
    pin: "0.11.0",
    newest: "0.11.0",
  } as const;
  const withOpen = fakeGh([{ number: 7, title: "x" }]);
  expect(await syncIssue(current, withOpen)).toBe("closed #7");
  const none = fakeGh([]);
  expect(await syncIssue(current, none)).toBe("nothing open, nothing to do");
  expect(none.calls).toHaveLength(1); // the list read, and nothing else
});

test("LORE_SOURCE_REF is read from the gate workflow, and a missing one is null (OTSK-686 N4)", async () => {
  expect(readSourceRef(await read(GATE_WORKFLOW))).toMatch(/^[0-9a-f]{40}$/);
  expect(readSourceRef("on: push\njobs: {}\n")).toBeNull();
  expect(() =>
    readSourceRef("env:\n  LORE_SOURCE_REF: not-a-commit\n"),
  ).toThrow(/40-hex commit/);
  expect(() =>
    readSourceRef(
      "env:\n  LORE_SOURCE_REF: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n  LORE_SOURCE_REF: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n",
    ),
  ).toThrow(/at most one/);
});

test("the source build is reported stale when LORE_SOURCE_REF is behind Context dev head (OTSK-686 N4)", async () => {
  const ref = "1".repeat(40);
  const head = "2".repeat(40);
  const workflowText = `jobs:\n  lore:\n    env:\n      LORE_SOURCE_REF: ${ref}\n`;
  const calls: string[][] = [];
  const run = async (command: string, args: readonly string[]) => {
    expect(command).toBe("gh");
    calls.push([...args]);
    return { stdout: `${head}\n`, stderr: "" };
  };
  const source = await readSourceStatus({ workflowText, run });
  expect(source).toEqual({
    sourceRef: ref,
    sourceHead: head,
    sourceStale: true,
  });
  expect(calls[0]).toEqual([
    "api",
    `repos/${SOURCE_REPOSITORY}/commits/dev`,
    "--jq",
    ".sha",
  ]);

  // The npm pin can be current while the source build is stale: still report.
  const verdict = await evaluate({
    pin: "1.0.0",
    newest: "0.15.1",
    schemasAt: async () => schemas({}),
    source,
  });
  expect(verdict).toMatchObject({
    state: "current",
    pin: "1.0.0",
    newest: "0.15.1",
    sourceRef: ref,
    sourceHead: head,
    sourceStale: true,
  });
  expect(issueTitle(verdict)).toContain("stale");
  expect(issueTitle(verdict)).toContain(ref);
  expect(issueTitle(verdict)).toContain(head);
  const body = issueBody(verdict);
  expect(body).toContain("stale");
  expect(body).toContain(ref);
  expect(body).toContain(head);

  const gh = fakeGh([]);
  expect(await syncIssue(verdict, gh)).toBe("opened a new issue");
  expect(gh.calls.some(([a, b]) => a === "issue" && b === "create")).toBe(true);
  expect(gh.calls.some(([a, b]) => a === "issue" && b === "close")).toBe(false);
});

test("a source build at Context dev head is current and stays quiet (OTSK-686 N4)", async () => {
  const ref = "1".repeat(40);
  const workflowText = `jobs:\n  lore:\n    env:\n      LORE_SOURCE_REF: ${ref}\n`;
  const source = await readSourceStatus({
    workflowText,
    run: async () => ({ stdout: `${ref}\n`, stderr: "" }),
  });
  expect(source).toEqual({
    sourceRef: ref,
    sourceHead: ref,
    sourceStale: false,
  });
  const verdict = await evaluate({
    pin: "1.0.0",
    newest: "0.15.1",
    schemasAt: async () => schemas({}),
    source,
  });
  expect(verdict).toMatchObject({
    state: "current",
    sourceRef: ref,
    sourceHead: ref,
    sourceStale: false,
  });
  expect(issueBody(verdict)).toContain("current");
  const gh = fakeGh([{ number: 7, title: "x" }]);
  expect(await syncIssue(verdict, gh)).toBe("closed #7");
});

test("a workflow without LORE_SOURCE_REF reads no gh head and reports no stale source (OTSK-686 N4)", async () => {
  let reads = 0;
  const run = async () => {
    reads += 1;
    return { stdout: "", stderr: "" };
  };
  const source = await readSourceStatus({ workflowText: "jobs: {}\n", run });
  expect(source).toEqual({
    sourceRef: null,
    sourceHead: null,
    sourceStale: false,
  });
  expect(reads).toBe(0);
  const verdict = await evaluate({
    pin: "1.0.0",
    newest: "0.15.1",
    schemasAt: async () => schemas({}),
    source,
  });
  expect(verdict).toMatchObject({
    state: "current",
    sourceRef: null,
    sourceHead: null,
    sourceStale: false,
  });
  expect(issueTitle(verdict)).not.toContain("stale");
  expect(issueBody(verdict)).toContain("no LORE_SOURCE_REF");
});

test("a gh read failure resolving Context dev head fails closed (OTSK-686 N4)", async () => {
  const ref = "1".repeat(40);
  const workflowText = `jobs:\n  lore:\n    env:\n      LORE_SOURCE_REF: ${ref}\n`;
  await expect(
    readSourceStatus({
      workflowText,
      run: async () => {
        throw Object.assign(new Error("exit 1"), {
          stderr: "gh: HTTP 403 Forbidden\nmore",
        });
      },
    }),
  ).rejects.toThrow(
    /could not read opum-ai\/opum-context dev head: gh: HTTP 403/,
  );
  await expect(
    readContextDevHead({
      run: async () => ({ stdout: "not-a-commit\n", stderr: "" }),
    }),
  ).rejects.toThrow(/not a commit/);
});

test("no required context reads the network for this: the workflow is schedule-only", async () => {
  const workflow = await read(".github/workflows/lore-pin-staleness.yml");
  const on = workflow.slice(
    workflow.indexOf("\non:"),
    workflow.indexOf("\npermissions:"),
  );
  expect(on).toContain("schedule:");
  expect(on).toContain("workflow_dispatch:");
  expect(on).not.toMatch(/pull_request|push:/);
  // And the gate itself never runs the detector or reads npm's latest.
  const gate = await read(GATE_WORKFLOW);
  expect(gate).not.toContain("node scripts/lore-pin-staleness");
  expect(gate).not.toMatch(/npm view/);
});

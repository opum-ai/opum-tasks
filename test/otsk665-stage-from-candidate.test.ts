// DRAFT for OTSK-665 (DEC-317 (a13) Q2, a17, a18). Not wired into any workflow
// and not yet reviewed; it pins the transferable verification half only.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  candidateRunProblems,
  candidateStagingProblems,
  expectedTarballs,
  reachableProblems,
  sha512Integrity,
} from "../scripts/verify-candidate.mjs";

const S = "a".repeat(40);
const M = "b".repeat(40);
const X = "1.0.0";

type Member = { name: string; body?: string };
type ExpectedRow = ReturnType<typeof expectedTarballs>[number];
type StoredRow = ExpectedRow & { integrity: string };

function tarBytes(members: Member[]): Buffer {
  const blocks: Buffer[] = [];
  for (const member of members) {
    const content = Buffer.from(member.body ?? "", "utf8");
    const header = Buffer.alloc(512);
    header.write(member.name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
    blocks.push(
      header,
      content,
      Buffer.alloc((512 - (content.length % 512)) % 512),
    );
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const tarball = (name: string, version = X): Buffer =>
  gzipSync(
    tarBytes([
      {
        name: "package/package.json",
        body: `${JSON.stringify({ name, version })}\n`,
      },
    ]),
  );

type Change = {
  name?: string;
  version?: string;
  bytes?: Buffer;
  extraFile?: string;
};

function candidate(
  over: (row: ExpectedRow, index: number) => Change = () => ({}),
) {
  const dir = mkdtempSync(join(tmpdir(), "otsk665-"));
  const rows: StoredRow[] = expectedTarballs(X).map((row, index) => {
    const change = over(row, index);
    const name = change.name ?? row.name;
    const version = change.version ?? row.version;
    writeFileSync(
      join(dir, row.filename),
      change.bytes ?? tarball(name, version),
    );
    return {
      ...row,
      integrity: sha512Integrity(readFileSync(join(dir, row.filename))),
    };
  });
  const first = over(expectedTarballs(X)[0]!, 0);
  if (first.extraFile !== undefined)
    writeFileSync(join(dir, first.extraFile), "x");
  return { dir, rows };
}

function receipt(rows: StoredRow[], over: Record<string, unknown> = {}) {
  return {
    repository: "opum-ai/opum-tasks",
    workflow: ".github/workflows/release.yml",
    run_id: 4242,
    run_attempt: 1,
    ref: "refs/heads/release/1.0.0",
    sha: S,
    rc: 1,
    tarballs: rows.map((row) => ({ ...row, attestation_id: "12345" })),
    ...over,
  };
}

const input = (dir: string, over: Record<string, unknown> = {}) => ({
  dir,
  repository: "opum-ai/opum-tasks",
  runId: "4242",
  sha: M,
  version: X,
  ...over,
});

test("a stored candidate at X is accepted; each identifying mismatch refuses", () => {
  {
    const { dir, rows } = candidate();
    expect(candidateStagingProblems(receipt(rows), input(dir))).toEqual([]);
  }
  const { dir, rows } = candidate();
  const cases: Array<
    [
      string,
      { receipt?: Record<string, unknown>; input?: Record<string, unknown> },
      RegExp,
    ]
  > = [
    [
      "another repository",
      { receipt: { repository: "opum-ai/opum-context" } },
      /belongs to/,
    ],
    [
      "another workflow",
      { receipt: { workflow: ".github/workflows/ci.yml" } },
      /was not packed by release\.yml/,
    ],
    ["another run", { receipt: { run_id: 999 } }, /not the requested/],
    ["a tag ref", { receipt: { ref: "refs/tags/v1.0.0" } }, /named branch/],
    ["an extra key", { receipt: { extra: true } }, /receipt keys/],
    ["seven tarballs", { receipt: { tarballs: [] } }, /exactly the eight/],
    [
      "a prerelease version",
      { input: { version: "1.0.0-rc.3" } },
      /not X\.Y\.Z/,
    ],
  ];
  for (const [label, change, pattern] of cases) {
    const problems = candidateStagingProblems(
      receipt(rows, change.receipt),
      input(dir, change.input),
    ).join("\n");
    expect(problems, label).toMatch(pattern);
  }
});

test("the bytes must hash to the receipt, hold the manifest, and the directory must hold exactly eight", () => {
  {
    const { dir, rows } = candidate();
    const wrong = receipt(
      rows.map((row, index) =>
        index === 0 ? { ...row, integrity: sha512Integrity("other") } : row,
      ),
    );
    expect(candidateStagingProblems(wrong, input(dir)).join("\n")).toMatch(
      /not the receipt's/,
    );
  }
  {
    // A manifest that disagrees with the receipt row, with an integrity that
    // matches the bytes: only the manifest read catches it.
    const { dir, rows } = candidate((row) =>
      row.name === "@opum-ai/tasks"
        ? { name: "@opum-ai/evil", bytes: tarball("@opum-ai/evil") }
        : {},
    );
    expect(
      candidateStagingProblems(receipt(rows), input(dir)).join("\n"),
    ).toMatch(/carry .*evil/);
  }
  {
    const { dir, rows } = candidate();
    writeFileSync(join(dir, "extra.tgz"), "x");
    expect(
      candidateStagingProblems(receipt(rows), input(dir)).join("\n"),
    ).toMatch(/unexpected extra\.tgz/);
  }
  {
    const { dir, rows } = candidate();
    rmSync(join(dir, rows[0]!.filename));
    expect(
      candidateStagingProblems(receipt(rows), input(dir)).join("\n"),
    ).toMatch(/missing/);
  }
});

test("the candidate's own run record must be this repository's release.yml at S, or every mismatch refuses", () => {
  const clean = {
    id: 4242,
    path: ".github/workflows/release.yml",
    repository: { full_name: "opum-ai/opum-tasks" },
    head_repository: { full_name: "opum-ai/opum-tasks" },
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_sha: S,
    head_branch: "release/1.0.0",
    run_attempt: 1,
  };
  const { rows } = candidate();
  const r = receipt(rows);
  expect(
    candidateRunProblems(clean, {
      repository: "opum-ai/opum-tasks",
      receipt: r,
    }),
  ).toEqual([]);
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      "another workflow file",
      { path: ".github/workflows/ci.yml" },
      /workflow path/,
    ],
    [
      "another repository",
      { repository: { full_name: "opum-ai/opum-context" } },
      /belongs to/,
    ],
    [
      "a fork head",
      { head_repository: { full_name: "evil/opum-tasks" } },
      /head repository/,
    ],
    ["a pull_request event", { event: "pull_request" }, /triggered by/],
    ["a failed run", { conclusion: "failure" }, /completed\/success/],
    ["a different commit", { head_sha: M }, /head_sha/],
    ["a different branch", { head_branch: "dev" }, /head_branch/],
    ["another attempt", { run_attempt: 2 }, /attempt/],
  ];
  for (const [label, change, pattern] of bad)
    expect(
      candidateRunProblems(
        { ...clean, ...change },
        { repository: "opum-ai/opum-tasks", receipt: r },
      ).join("\n"),
      label,
    ).toMatch(pattern);
});

test("S must be reachable from M, and M from a fresh origin/main, each refused separately", () => {
  expect(reachableProblems(S, M, () => ({ status: 0 }))).toEqual([]);
  expect(reachableProblems(S, M, () => ({ status: 1 })).join("\n")).toMatch(
    /is not reachable from/,
  );
  expect(
    reachableProblems(
      M,
      "origin/main",
      () => ({ status: 1 }),
      "M, the staging head,",
    ).join("\n"),
  ).toMatch(/M, the staging head/);
  expect(reachableProblems(S, M, () => undefined as never).join("\n")).toMatch(
    /returned no result/,
  );
  expect(
    reachableProblems(S, M, () => {
      throw new Error("git missing");
    }).join("\n"),
  ).toMatch(/could not check/);
  expect(reachableProblems(S, "", () => ({ status: 0 })).join("\n")).toMatch(
    /no reachability ref/,
  );
  expect(
    reachableProblems("short", M, () => ({ status: 0 })).join("\n"),
  ).toMatch(/40 lowercase hex/);
});

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PROMOTE_TAG,
  RELEASE_PACKAGES,
  distTagWarningAnnotation,
  postCutWording,
  promotedSummary,
  recordDistTagSettlement,
  tagReadBackWarning,
  tagsRecheck,
} from "../scripts/promote-release.mjs";

/**
 * OTSK-465 / QCLI-465: promote-release.mjs must not exit 1 on npm read lag
 * after every write returned success, because that exit skips
 * ensureGitHubRelease, readBackReadme and the final exit decision. The
 * post-promotion dist-tag read-back waits out the lag like the README
 * read-back (QCLI-400) and then WARNS, naming the reads it made, saying the
 * writes returned success, and instructing the operator not to re-publish or
 * unpublish. The --rollback path is unchanged.
 */

const VERSION = "0.13.0";
const RECORD_PATH = "record.json";
const RECORD = {
  schemaVersion: 1 as const,
  kind: "quest.promotion-record.v1" as const,
  version: VERSION,
  recordedAt: "2026-10-07T14:51:03.000Z",
  packages: RELEASE_PACKAGES.map((name) => ({
    name,
    priorLatest: "0.12.0",
  })),
};
const FINAL = { filename: `opum-ai-tasks-${VERSION}.tgz` };
const ALIAS_FINAL = { filename: `opum-ai-quest-${VERSION}.tgz` };

const promoteSource = readFileSync(
  new URL("../scripts/promote-release.mjs", import.meta.url),
  "utf8",
);

/**
 * Inspect main()'s post-promotion layout: after promote() succeeded, the
 * verifyTags read-back handler itself may not exit or return, and
 * ensureGitHubRelease must still be followed by readBackReadme() and the
 * final exit decision.
 */
function continuationProblems(source: string): string[] {
  const mainStart = source.indexOf("async function main(");
  if (mainStart === -1) return ["main() not found"];
  const mainSource = source.slice(mainStart);
  const promoteIndex = mainSource.indexOf("await promote({");
  const readBackIndex = mainSource.lastIndexOf("verifyTags({ expected })");
  const verifyIndex = mainSource.indexOf(
    "verifyFinalLauncher({",
    readBackIndex,
  );
  const cutIndex = mainSource.indexOf("ensureGitHubRelease(", readBackIndex);
  if (
    promoteIndex === -1 ||
    readBackIndex === -1 ||
    verifyIndex === -1 ||
    cutIndex === -1
  )
    return ["post-promotion layout not found"];
  const problems: string[] = [];
  if (readBackIndex <= promoteIndex)
    problems.push("verifyTags read-back does not follow await promote(");
  // The dist-tag read-back handler only: the verifyFinalLauncher integrity
  // gates after it keep their own exits.
  const readBackHandler = mainSource.slice(readBackIndex, verifyIndex);
  if (readBackHandler.includes("process.exit"))
    problems.push(
      "the post-promotion read-back can exit before ensureGitHubRelease",
    );
  if (readBackHandler.includes("return;"))
    problems.push(
      "the post-promotion read-back can return before ensureGitHubRelease",
    );
  if (!readBackHandler.includes("tagReadBackWarning"))
    problems.push("the post-promotion read-back does not warn on !check.ok");
  if (!readBackHandler.includes("recordDistTagSettlement"))
    problems.push(
      "the post-promotion read-back does not record settled in $GITHUB_OUTPUT",
    );
  const afterCut = mainSource.slice(cutIndex);
  if (!afterCut.includes("readBackReadme()"))
    problems.push("readBackReadme() is not after ensureGitHubRelease");
  if (!afterCut.includes("if (!cut.ok) process.exit(1)"))
    problems.push("the final exit decision is not after ensureGitHubRelease");
  return problems;
}

test("tagReadBackWarning names the reads, states the writes returned success, and says not to re-publish or unpublish", () => {
  const wrong = [
    `@opum-ai/tasks-linux-x64: ${PROMOTE_TAG} reads "0.12.0", expected ${VERSION}`,
    `@opum-ai/quest: ${PROMOTE_TAG} reads null, expected ${VERSION}`,
  ];
  const message = tagReadBackWarning(VERSION, {
    ok: false,
    attempts: 10,
    wrong,
  });
  // Names every read it made and how many.
  expect(message).toContain("after 10 read(s)");
  for (const line of wrong) expect(message).toContain(line);
  // States the writes returned success.
  expect(message).toContain("the writes returned success");
  // Instructs the operator not to re-publish or unpublish, like the README
  // read-back's "do NOT roll back or unpublish".
  expect(message).toContain("do NOT re-publish or unpublish");
  expect(message).toContain("do NOT roll back");
  expect(message).toContain("re-run the promote");
  // A concrete re-measure, like README_RECHECK.
  expect(message).toContain(tagsRecheck(VERSION));
});

test("tagsRecheck is a one-shot pinned verifyTags read for this version, safely shell-quoted", () => {
  const command = tagsRecheck("1.2.3");
  expect(command).toContain("verifyTags");
  expect(command).toContain("attempts: 1");
  expect(command).toContain("RELEASE_PACKAGES");
  expect(command).toContain('"1.2.3"');
  expect(command).not.toContain('"0.13.0"');
  // Single-quoted shell program: no single quote inside may terminate it.
  expect(command.startsWith("node --input-type=module -e '")).toBe(true);
  expect(command.endsWith("'")).toBe(true);
  const program = command.slice("node --input-type=module -e '".length, -1);
  expect(program).not.toContain("'");
});

test("promotedSummary states the settled verdict, and never claims latest when the read-back has not settled", () => {
  const settled = promotedSummary({
    record: RECORD,
    final: FINAL,
    aliasFinal: ALIAS_FINAL,
    check: { ok: true, attempts: 3, wrong: [] },
    recordPath: RECORD_PATH,
  });
  expect(settled).toContain(
    `${PROMOTE_TAG} reads ${VERSION} on all ${RECORD.packages.length} packages (anonymous registry read, 3 checks)`,
  );
  expect(settled).toContain(FINAL.filename);
  expect(settled).toContain(ALIAS_FINAL.filename);
  expect(settled).toContain(`--rollback ${RECORD_PATH}`);

  const unsettled = promotedSummary({
    record: RECORD,
    final: FINAL,
    aliasFinal: ALIAS_FINAL,
    check: {
      ok: false,
      attempts: 10,
      wrong: [
        `@opum-ai/tasks: ${PROMOTE_TAG} reads "0.12.0", expected ${VERSION}`,
      ],
    },
    recordPath: RECORD_PATH,
  });
  expect(unsettled).toContain(
    `${PROMOTE_TAG} had not settled to ${VERSION} on all ${RECORD.packages.length} packages after 10 read(s)`,
  );
  expect(unsettled).toContain("see the WARNING above");
  expect(unsettled).not.toContain(`${PROMOTE_TAG} reads ${VERSION} on all`);
  // The launcher/alias integrity half did settle, and the rollback hint stays.
  expect(unsettled).toContain(FINAL.filename);
  expect(unsettled).toContain(ALIAS_FINAL.filename);
  expect(unsettled).toContain(`--rollback ${RECORD_PATH}`);
});

test("post-cut wording never claims a verified promotion unconditionally", () => {
  // The region after the release cut runs whether or not the dist-tag
  // read-back settled, so it must take its wording from check.ok rather than
  // carrying an unconditional "is verified" literal.
  const mainStart = promoteSource.indexOf("async function main(");
  const mainSource = promoteSource.slice(mainStart);
  const readBackIndex = mainSource.lastIndexOf("verifyTags({ expected })");
  const cutIndex = mainSource.indexOf("ensureGitHubRelease(", readBackIndex);
  expect(cutIndex).toBeGreaterThan(-1);
  const afterCut = mainSource.slice(cutIndex);
  expect(afterCut).not.toContain("is verified");
  expect(afterCut).not.toContain("complete and verified");
  // Both post-cut reports still tell the operator not to roll back.
  expect(afterCut).toContain("-- do NOT roll back for this.");
  expect(afterCut).toContain("; do NOT roll back or unpublish for this.");
  expect(afterCut).toContain("postCut.cutLead");
  expect(afterCut).toContain("postCut.readmeLead");

  // A settled read-back keeps the existing verified wording.
  const settled = postCutWording({ ok: true });
  expect(settled.cutLead).toBe(`npm ${PROMOTE_TAG} moved and is verified`);
  expect(settled.readmeLead).toBe("The promotion is complete and verified");

  // An unsettled read-back says the writes returned success and the dist-tag
  // read-back has not yet settled instead.
  const unsettled = postCutWording({ ok: false });
  for (const lead of [unsettled.cutLead, unsettled.readmeLead]) {
    expect(lead).not.toContain("verified");
    expect(lead.toLowerCase()).toContain("the writes returned success");
    expect(lead).toContain("dist-tag read-back has not yet settled");
    expect(lead).toContain("(see the WARNING above)");
  }
});

test("recordDistTagSettlement writes settled=true on the normal path and settled=false plus a ::warning:: annotation when unsettled", () => {
  const dir = mkdtempSync(join(tmpdir(), "otsk465-settled-"));
  try {
    // Settled path: appends (never truncates) settled=true; no annotation.
    const settledOutput = join(dir, "settled-output");
    writeFileSync(settledOutput, "existing=1\n");
    const settledLog: string[] = [];
    expect(
      recordDistTagSettlement(
        VERSION,
        { ok: true, attempts: 3, wrong: [] },
        {
          env: { GITHUB_OUTPUT: settledOutput },
          log: (line: string) => settledLog.push(line),
        },
      ),
    ).toBe("true");
    expect(readFileSync(settledOutput, "utf8")).toBe(
      "existing=1\nsettled=true\n",
    );
    expect(settledLog).toEqual([]);

    // Unsettled path: writes settled=false and emits one ::warning:: line.
    const unsettledOutput = join(dir, "unsettled-output");
    const unsettledLog: string[] = [];
    expect(
      recordDistTagSettlement(
        VERSION,
        { ok: false, attempts: 10, wrong: [`@opum-ai/tasks: lagging`] },
        {
          env: { GITHUB_OUTPUT: unsettledOutput },
          log: (line: string) => unsettledLog.push(line),
        },
      ),
    ).toBe("false");
    expect(readFileSync(unsettledOutput, "utf8")).toBe("settled=false\n");
    expect(unsettledLog).toHaveLength(1);
    const annotation = unsettledLog[0] ?? "";
    expect(annotation).toBe(
      distTagWarningAnnotation(VERSION, {
        ok: false,
        attempts: 10,
        wrong: [],
      }),
    );
    expect(annotation.startsWith("::warning::")).toBe(true);
    expect(annotation).not.toContain("\n");
    expect(annotation).toContain(VERSION);
    expect(annotation).toContain("10 read(s)");
    expect(annotation).toContain("the writes returned success");
    expect(annotation).toContain("do NOT re-publish or unpublish");

    // A local run has no GITHUB_OUTPUT: no file write is attempted and the
    // value is still returned.
    expect(
      recordDistTagSettlement(
        VERSION,
        { ok: true, attempts: 1, wrong: [] },
        {
          env: {},
          append: () => {
            throw new Error("must not write without GITHUB_OUTPUT");
          },
          log: () => {},
        },
      ),
    ).toBe("true");

    // A failed output write warns and never stops the run.
    const warnings: string[] = [];
    const fallbackLog: string[] = [];
    expect(
      recordDistTagSettlement(
        VERSION,
        { ok: false, attempts: 10, wrong: [] },
        {
          env: { GITHUB_OUTPUT: unsettledOutput },
          append: () => {
            throw new Error("disk full");
          },
          log: (line: string) => fallbackLog.push(line),
          warn: (line: string) => warnings.push(line),
        },
      ),
    ).toBe("false");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not write settled=false");
    expect(warnings[0]).toContain("disk full");
    expect(fallbackLog).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the post-promotion read-back warns and cannot exit or return before the GitHub Release and README read-back", () => {
  expect(continuationProblems(promoteSource)).toEqual([]);
  // Positive control: the rollback path keeps its fail-fast verifyTags exit,
  // so the inspection above is about the post-promotion one only.
  const mainStart = promoteSource.indexOf("async function main(");
  const mainSource = promoteSource.slice(mainStart);
  const rollbackStart = mainSource.indexOf(
    "if (rollbackPath) {\n      console.log(",
  );
  const rollbackBranch = mainSource.slice(
    rollbackStart,
    mainSource.indexOf("return;", rollbackStart),
  );
  expect(rollbackBranch).toContain("verifyTags({ expected })");
  expect(rollbackBranch).toContain("if (!check.ok) process.exit(1)");
});

test("mutation control: restoring the fail-fast exit is caught by the layout inspection", () => {
  const warningLine =
    "if (!check.ok) console.warn(tagReadBackWarning(record.version, check));";
  expect(promoteSource).toContain(warningLine);
  const mutated = promoteSource.replace(
    warningLine,
    "if (!check.ok) process.exit(1);",
  );
  expect(mutated).not.toBe(promoteSource);
  expect(continuationProblems(mutated)).toEqual([
    "the post-promotion read-back can exit before ensureGitHubRelease",
    "the post-promotion read-back does not warn on !check.ok",
  ]);
});

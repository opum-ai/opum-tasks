import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PROMOTE_TAG,
  READ_BACK_ATTEMPTS,
  READ_BACK_DELAY_MS,
  RERUN_WAIT_MINUTES,
  RELEASE_PACKAGES,
  distTagWarningAnnotation,
  postCutWording,
  promotedSummary,
  recordDistTagSettlement,
  tagReadBackWarning,
  tagsRecheck,
  unsettledClosingLine,
  verifyTags,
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
 * Inspect main()'s post-promotion layout: the whole stretch from the
 * verifyTags read-back to ensureGitHubRelease. Only the two integrity exits
 * (!bytes.ok, !aliasBytes.ok) may exit there, and both must be there; any
 * other process.exit, return or throw in the stretch is a fault, because it
 * would skip the GitHub Release and README read-back. A return or throw is
 * looked for anywhere in the stretch -- the program's own conditional exits
 * are one-liners like `if (!ok) return;`, never alone at a line start --
 * after comments are removed, so a word in a comment cannot trip the scan.
 * ensureGitHubRelease must still be followed by readBackReadme() and the
 * final exit decision.
 */
function continuationProblems(source: string): string[] {
  const mainStart = source.indexOf("async function main(");
  if (mainStart === -1) return ["main() not found"];
  const mainSource = source.slice(mainStart);
  const promoteIndex = mainSource.indexOf("await promote({");
  const readBackIndex = mainSource.lastIndexOf("verifyTags({ expected })");
  const cutIndex = mainSource.indexOf("ensureGitHubRelease(", readBackIndex);
  if (promoteIndex === -1 || readBackIndex === -1 || cutIndex === -1)
    return ["post-promotion layout not found"];
  const problems: string[] = [];
  if (readBackIndex <= promoteIndex)
    problems.push("verifyTags read-back does not follow await promote(");
  const stretch = mainSource.slice(readBackIndex, cutIndex);
  const code = stretch
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const exits = code.split("process.exit(").length - 1;
  if (exits !== 2)
    problems.push(
      `the post-promotion stretch has ${exits} process.exit call(s), expected exactly the two integrity exits`,
    );
  if (!code.includes("if (!bytes.ok)"))
    problems.push("the launcher integrity exit (!bytes.ok) is missing");
  if (!code.includes("if (!aliasBytes.ok)"))
    problems.push("the alias integrity exit (!aliasBytes.ok) is missing");
  if (/\breturn\b/.test(code))
    problems.push(
      "the post-promotion stretch can return before ensureGitHubRelease",
    );
  if (/\bthrow\b/.test(code))
    problems.push(
      "the post-promotion stretch can throw before ensureGitHubRelease",
    );
  if (!code.includes("tagReadBackWarning"))
    problems.push("the post-promotion read-back does not warn on !check.ok");
  if (!code.includes("recordDistTagSettlement"))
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

test("tagReadBackWarning separates the program's finished wait from the 30-minute allowance, and an unreadable tag from a wrong value", () => {
  const wrong = [
    `@opum-ai/tasks-linux-x64: ${PROMOTE_TAG} reads "0.12.0", expected ${VERSION}`,
    `@opum-ai/quest: dist-tags unreadable (https://registry.npmjs.org/-/package/@opum-ai%2fquest/dist-tags answered 503, not 200)`,
  ];
  const attempts = READ_BACK_ATTEMPTS;
  const message = tagReadBackWarning(VERSION, {
    ok: false,
    attempts,
    wrong,
  });
  // Names every read it made and how many.
  expect(message).toContain(`after ${attempts} read(s)`);
  for (const line of wrong) expect(message).toContain(line);
  // States the writes returned success, and the first line stays true for an
  // unreadable tag: it says the read-back could not be confirmed, not that
  // npm does not yet serve the version.
  expect(message).toContain("the writes returned success");
  expect(message).toContain("could not be confirmed on every package");
  expect(message).not.toContain("does not yet serve");
  // What the program did, computed from its own constants: ten reads, nine
  // pauses (the sleeps between the reads), 135 s in all -- and that wait is
  // already over when the warning prints.
  const pauses = attempts - 1;
  expect(message).toContain("The program's own wait is over");
  expect(message).toContain(
    `it made ${attempts} read(s) over ${(pauses * READ_BACK_DELAY_MS) / 1000} s`,
  );
  expect(message).toContain(
    `${pauses} pause${pauses === 1 ? "" : "s"} of ${READ_BACK_DELAY_MS / 1000} s each`,
  );
  // npm can need longer: the allowance is the one named constant, not a
  // second number in the text.
  expect(message).toContain(
    `allow ${RERUN_WAIT_MINUTES} minutes from now before running the promotion again`,
  );
  // In those minutes: repeat the printed re-check; do not re-run the promote.
  expect(message).toContain(
    `In those ${RERUN_WAIT_MINUTES} minutes, repeat the printed re-check now and then, from the repository root; do NOT re-run the promote`,
  );
  // A concrete re-measure, like README_RECHECK.
  expect(message).toContain(tagsRecheck(VERSION));
  // The printed value of the re-check counts, not its exit code.
  expect(message).toContain(
    "The printed value of the re-check counts, not its exit code",
  );
  expect(message).toContain(`prints "ok":true`);
  // After the allowance: an old or missing value is repaired by the same
  // promote command again with the same record and qualification run, which
  // moves tags and does not re-publish.
  expect(message).toContain(
    `After the ${RERUN_WAIT_MINUTES} minutes: if the re-check still shows an old or missing value`,
  );
  expect(message).toContain("re-run the same promote command");
  expect(message).toContain("--record");
  expect(message).toContain("--qualification-run");
  expect(message).toContain("does not re-publish");
  // A re-check that could not read the tag is a separate case: nothing is
  // known about that tag, so the re-check is repeated first -- it is not the
  // old or missing value that justifies the rerun.
  expect(message).toContain(
    `If the re-check says "dist-tags unreadable", nothing is known about that tag: repeat the re-check first`,
  );
  // Lore's promotion waits for the printed "ok":true.
  expect(message).toContain("Lore's promotion waits until the re-check prints");
  expect(message).toContain("exit 0 no longer proves");
  // What not to do, after what to do, without a limit.
  expect(message).toContain("Do NOT re-publish or unpublish for this, ever");
  expect(message).toContain("do NOT roll back");
});

test("verifyTags keeps the read error in the wrong line: a 503 and an old value give two different lines, and ok stays false", async () => {
  const unreadable =
    "https://registry.npmjs.org/-/package/@opum-ai%2ftasks-linux-x64/dist-tags answered 503, not 200";
  const check = await verifyTags({
    expected: {
      "@opum-ai/tasks-linux-x64": VERSION,
      "@opum-ai/tasks-linux-arm64": VERSION,
    },
    readTags: async (name: string) => {
      if (name === "@opum-ai/tasks-linux-x64") throw new Error(unreadable);
      return { [PROMOTE_TAG]: "0.12.0" };
    },
    attempts: 2,
    sleep: async () => {},
  });
  expect(check.ok).toBe(false);
  expect(check.attempts).toBe(2);
  // Two different lines: the failed read is named as unreadable, not as the
  // value npm served ("reads null"), and the old value is named as a value.
  expect(check.wrong).toEqual([
    `@opum-ai/tasks-linux-x64: dist-tags unreadable (${unreadable})`,
    `@opum-ai/tasks-linux-arm64: ${PROMOTE_TAG} reads "0.12.0", expected ${VERSION}`,
  ]);
  expect(check.wrong[0]).not.toContain("reads null");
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
    "the post-promotion stretch has 3 process.exit call(s), expected exactly the two integrity exits",
    "the post-promotion read-back does not warn on !check.ok",
  ]);
});

test("the layout inspection catches the reviewer's three fault injections", () => {
  // 1. An exit directly before the post-cut wording.
  const postCutLine = "const postCut = postCutWording(check);";
  expect(promoteSource).toContain(postCutLine);
  const exitBeforePostCut = promoteSource.replace(
    postCutLine,
    `if (!check.ok) process.exit(1);\n  ${postCutLine}`,
  );
  expect(exitBeforePostCut).not.toBe(promoteSource);
  expect(continuationProblems(exitBeforePostCut)).toContain(
    "the post-promotion stretch has 3 process.exit call(s), expected exactly the two integrity exits",
  );

  // 2. An exit directly before the "Promoted:" summary.
  const summaryLine =
    "      promotedSummary({ record, final, aliasFinal, check, recordPath }),";
  expect(promoteSource).toContain(summaryLine);
  const exitBeforeSummary = promoteSource.replace(
    summaryLine,
    `if (!check.ok) process.exit(1);\n      ${summaryLine}`,
  );
  expect(exitBeforeSummary).not.toBe(promoteSource);
  expect(continuationProblems(exitBeforeSummary)).toContain(
    "the post-promotion stretch has 3 process.exit call(s), expected exactly the two integrity exits",
  );

  // 3. A throw directly after recordDistTagSettlement.
  const settlementLine = "recordDistTagSettlement(record.version, check);";
  expect(promoteSource).toContain(settlementLine);
  const throwAfterSettlement = promoteSource.replace(
    settlementLine,
    `${settlementLine}\n    throw new Error("stop");`,
  );
  expect(throwAfterSettlement).not.toBe(promoteSource);
  expect(continuationProblems(throwAfterSettlement)).toContain(
    "the post-promotion stretch can throw before ensureGitHubRelease",
  );
});

test("main takes the post-cut wording from the live check, never a literal ok", () => {
  const mainStart = promoteSource.indexOf("async function main(");
  const mainSource = promoteSource.slice(mainStart);
  expect(mainSource).toContain("const postCut = postCutWording(check);");
  // Control: the reviewer's copy replaced the live check with a literal ok
  // and the tests stayed green; this one goes red on that mutation.
  const mutated = mainSource.replace(
    "const postCut = postCutWording(check);",
    "const postCut = postCutWording({ ok: true });",
  );
  expect(mutated).not.toBe(mainSource);
  expect(mutated).not.toContain("const postCut = postCutWording(check);");
});

test("main passes the live check into the promoted summary and the dist-tag note", () => {
  const mainStart = promoteSource.indexOf("async function main(");
  const mainSource = promoteSource.slice(mainStart);
  expect(mainSource).toContain(
    "promotedSummary({ record, final, aliasFinal, check, recordPath }),",
  );
  expect(mainSource).toContain("const distTagNote = check.ok");
  // Controls: a summary that is always settled, and a distTagNote that is
  // always settled, both go red.
  const settledSummary = mainSource.replace(
    "promotedSummary({ record, final, aliasFinal, check, recordPath }),",
    "promotedSummary({ record, final, aliasFinal, check: { ok: true }, recordPath }),",
  );
  expect(settledSummary).not.toBe(mainSource);
  expect(settledSummary).not.toContain(
    "promotedSummary({ record, final, aliasFinal, check, recordPath }),",
  );
  const settledNote = mainSource.replace(
    "const distTagNote = check.ok",
    "const distTagNote = true",
  );
  expect(settledNote).not.toBe(mainSource);
  expect(settledNote).not.toContain("const distTagNote = check.ok");
});

test("one closing line at the very end of the run when the tags are not confirmed", () => {
  const line = unsettledClosingLine();
  // First what is wrong, then what to do; it points at the WARNING for the
  // do-nots, and its allowance is the same constant the WARNING prints.
  expect(line).toContain("has not yet settled");
  expect(line.indexOf("has not yet settled")).toBeLessThan(
    line.indexOf(`allow ${RERUN_WAIT_MINUTES} minutes from now`),
  );
  expect(line).toContain(`allow ${RERUN_WAIT_MINUTES} minutes from now`);
  expect(line).toContain("re-measure with the pinned read");
  expect(line).toContain("re-run the same promote command");
  // It prints only when the read-back did not settle, after the README
  // read-back and before the final exit decision: the very end of the run.
  const mainStart = promoteSource.indexOf("async function main(");
  const mainSource = promoteSource.slice(mainStart);
  const readmeCall = mainSource.indexOf(
    "const readme = await readBackReadme();",
  );
  const finalExit = mainSource.indexOf(
    "if (!cut.ok) process.exit(1)",
    readmeCall,
  );
  expect(readmeCall).toBeGreaterThan(-1);
  expect(finalExit).toBeGreaterThan(readmeCall);
  const tail = mainSource.slice(readmeCall, finalExit);
  expect(tail).toContain(
    "if (!check.ok) console.warn(unsettledClosingLine());",
  );
  // Control: with the closing warn removed, the run would end on the good
  // README result after an unsettled read.
  const removed = mainSource.replace(
    "if (!check.ok) console.warn(unsettledClosingLine());",
    "",
  );
  expect(removed).not.toBe(mainSource);
  expect(removed).not.toContain("unsettledClosingLine()");
});

test("one constant holds the 30 minutes: the warning and the closing line take it from there, the runbook writes it out", () => {
  expect(RERUN_WAIT_MINUTES).toBe(30);
  // Neither text writes the number out: both templates interpolate the
  // constant, so the allowance cannot drift from it by a second number.
  const scriptSource = readFileSync(
    new URL("../scripts/promote-release.mjs", import.meta.url),
    "utf8",
  );
  const warningBody = scriptSource.slice(
    scriptSource.indexOf("export function tagReadBackWarning("),
    scriptSource.indexOf("export function promotedSummary("),
  );
  expect(warningBody).toContain(`\${RERUN_WAIT_MINUTES}`);
  expect(warningBody).not.toMatch(/\b30\b/);
  const closingBody = scriptSource.slice(
    scriptSource.indexOf("export function unsettledClosingLine()"),
    scriptSource.indexOf("export function repairHint("),
  );
  expect(closingBody).toContain(`\${RERUN_WAIT_MINUTES}`);
  expect(closingBody).not.toMatch(/\b30\b/);
  // The generated texts do carry the allowance, from the constant.
  const texts = [
    tagReadBackWarning(VERSION, {
      ok: false,
      attempts: READ_BACK_ATTEMPTS,
      wrong: [`@opum-ai/tasks: ${PROMOTE_TAG} reads "0.12.0"`],
    }),
    unsettledClosingLine(),
  ].join("\n");
  expect(texts).toContain(`${RERUN_WAIT_MINUTES} minutes from now`);
  // The runbook writes the same allowance out, with the same unreadable-case
  // separation the warning gives. The prose wraps its lines, so the phrases
  // are read whitespace-insensitively.
  const runbook = readFileSync(
    new URL(
      "../docs/runbooks/quest-cli-package-and-release.md",
      import.meta.url,
    ),
    "utf8",
  );
  const prose = runbook.replace(/\s+/g, " ");
  expect(prose).toContain("allow 30 minutes from now");
  expect(prose).toContain("do not re-run the promote");
  expect(prose).toContain(
    'the re-check says "dist-tags unreadable", nothing is known',
  );
  expect(prose).toContain("repeat the re-check first");
});

test("one-line conditional exits after the read-back are caught: throw and return behind a condition on the same line", () => {
  const settlementLine = "recordDistTagSettlement(record.version, check);";
  expect(promoteSource).toContain(settlementLine);
  // The program's own conditional exits are one-liners; each must be caught
  // even though the word does not start a line.
  const throwOnLine = promoteSource.replace(
    settlementLine,
    `${settlementLine} if (!check.ok) throw new Error("stop");`,
  );
  expect(throwOnLine).not.toBe(promoteSource);
  expect(continuationProblems(throwOnLine)).toContain(
    "the post-promotion stretch can throw before ensureGitHubRelease",
  );
  const returnOnLine = promoteSource.replace(
    settlementLine,
    `${settlementLine} if (!check.ok) return;`,
  );
  expect(returnOnLine).not.toBe(promoteSource);
  expect(continuationProblems(returnOnLine)).toContain(
    "the post-promotion stretch can return before ensureGitHubRelease",
  );
});

test("the program header does not claim the release is cut only after latest is verified", () => {
  const header = promoteSource.slice(0, promoteSource.indexOf("import {"));
  expect(header).not.toContain("Once `latest` is verified moved");
  expect(header).toContain("cut whether or not the dist-tag");
  expect(header).toContain("read-back settled");
  expect(header).toContain("read is a warning, not a failure");
  // Control: restoring the old claim goes red.
  const mutated = header.replace(
    "The release is cut whether or not the dist-tag\n// read-back settled",
    "Once `latest` is verified moved, the release is cut",
  );
  expect(mutated).not.toBe(header);
  expect(mutated).toContain("Once `latest` is verified moved");
  expect(mutated).not.toContain("cut whether or not the dist-tag");
});

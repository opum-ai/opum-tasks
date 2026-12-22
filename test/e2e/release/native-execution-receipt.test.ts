import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildReceipt,
  REQUIRED_JOBS,
  REQUIRED_PLATFORMS,
  sha256,
  validateReceipt,
  waitForPublished,
} from "../../../scripts/qualification/native-execution-receipt.mjs";

/**
 * QCLI-135. A receipt is only evidence if the thing it describes is the thing
 * being published, so every test here attacks that binding rather than the
 * document's shape.
 */

const COMMIT = "a".repeat(40);

/** A minimal npm/ tree: six platform packages whose manifests match their bytes. */
async function fixture(
  mutate: (platform: string, bytes: Buffer) => Buffer = (_p, bytes) => bytes,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "quest-receipt-fixture-"));
  for (const platform of REQUIRED_PLATFORMS) {
    const executable = platform.startsWith("win32-")
      ? "opum-tasks.exe"
      : "opum-tasks";
    const packageDirectory = join(directory, "npm", `tasks-${platform}`);
    await mkdir(join(packageDirectory, "bin"), { recursive: true });
    const bytes = mutate(platform, Buffer.from(`binary for ${platform}`));
    await writeFile(join(packageDirectory, "bin", executable), bytes);
    await writeFile(
      join(packageDirectory, "package.json"),
      JSON.stringify({
        name: `@opum-ai/tasks-${platform}`,
        taskBinarySha256: sha256(bytes),
      }),
    );
  }
  return directory;
}

const successfulJobs = REQUIRED_JOBS.map((name: string) => ({
  name,
  conclusion: "success",
}));

const CI_RUN = {
  runEvent: "workflow_dispatch",
  runRef: "refs/heads/dev",
  committedPrograms: true,
};

test("the receipt records the run faithfully, excluding only the job writing it", async () => {
  const directory = await fixture();
  try {
    const receipt = await buildReceipt({
      commit: COMMIT,
      version: "9.9.9",
      runId: 1234,
      ...CI_RUN,
      // The emitting job has not concluded at the moment it writes this
      // document, so recording it as successful would be an assertion about
      // the future. Any OTHER job the workflow grows is recorded as it was.
      jobs: [
        ...successfulJobs,
        { name: "native-execution-receipt", conclusion: null },
        { name: "some-later-job", conclusion: "success" },
      ],
      directory,
    });
    expect(receipt.ciRun.jobs.map((job: { name: string }) => job.name)).toEqual(
      [...REQUIRED_JOBS, "some-later-job"],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a red job is never hidden, required or not", async () => {
  const directory = await fixture();
  try {
    await expect(
      buildReceipt({
        commit: COMMIT,
        runId: 1,
        ...CI_RUN,
        jobs: [
          ...successfulJobs,
          { name: "flaky-extra", conclusion: "failure" },
        ],
        directory,
      }),
    ).rejects.toThrow(/did not succeed: flaky-extra \(failure\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unconcluded or skipped sibling job does not block the release", async () => {
  const directory = await fixture();
  try {
    // A workflow may legitimately grow a docs lint or a code scan that is still
    // running, or skipped by a condition, when the receipt job polls the API.
    // Neither is a failure, neither can honestly be recorded as a success, and
    // neither is a reason to refuse to emit a receipt for a green matrix.
    const receipt = await buildReceipt({
      commit: COMMIT,
      runId: 1,
      ...CI_RUN,
      jobs: [
        ...successfulJobs,
        { name: "docs-lint", conclusion: null },
        { name: "code-scan", conclusion: "skipped" },
      ],
      directory,
    });
    expect(receipt.ciRun.jobs.map((job: { name: string }) => job.name)).toEqual(
      [...REQUIRED_JOBS],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a receipt cannot be built from a run that skipped or failed a platform", async () => {
  const directory = await fixture();
  try {
    await expect(
      buildReceipt({
        commit: COMMIT,
        runId: 1,
        ...CI_RUN,
        jobs: successfulJobs.filter((job) => job.name !== "win32-arm64"),
        directory,
      }),
    ).rejects.toThrow(/missing: win32-arm64/);

    await expect(
      buildReceipt({
        commit: COMMIT,
        runId: 1,
        ...CI_RUN,
        jobs: successfulJobs.map((job) =>
          job.name === "linux-x64"
            ? { name: job.name, conclusion: "failure" }
            : job,
        ),
        directory,
      }),
    ).rejects.toThrow(/did not succeed: linux-x64/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a manifest that disagrees with the binary beside it never reaches a receipt", async () => {
  const directory = await fixture();
  try {
    await writeFile(
      join(directory, "npm", "tasks-darwin-x64", "package.json"),
      JSON.stringify({
        name: "@opum-ai/tasks-darwin-x64",
        taskBinarySha256: "b".repeat(64),
      }),
    );
    await expect(
      buildReceipt({
        commit: COMMIT,
        runId: 1,
        ...CI_RUN,
        jobs: successfulJobs,
        directory,
      }),
    ).rejects.toThrow(/does not match its own manifest/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the gate refuses a receipt bound to a different commit or version", async () => {
  const directory = await fixture();
  try {
    const receipt = await buildReceipt({
      commit: COMMIT,
      version: "1.0.0",
      runId: 7,
      ...CI_RUN,
      jobs: successfulJobs,
      directory,
    });

    expect(
      await validateReceipt(receipt, {
        commit: COMMIT,
        version: "1.0.0",
        directory,
      }),
    ).toEqual({ ok: true, problems: [], ref: "refs/heads/dev" });

    // The exact failure QCLI-135 was filed for: a receipt that outlived the
    // release it described.
    const staleCommit = await validateReceipt(receipt, {
      commit: "c".repeat(40),
      version: "1.0.0",
      directory,
    });
    expect(staleCommit.ok).toBe(false);
    expect(staleCommit.problems.join(" ")).toContain("but the release is");

    const staleVersion = await validateReceipt(receipt, {
      commit: COMMIT,
      version: "1.0.1",
      directory,
    });
    expect(staleVersion.ok).toBe(false);
    expect(staleVersion.problems.join(" ")).toContain("version 1.0.0");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the gate re-derives digests from disk, so a self-consistent receipt is not enough", async () => {
  const directory = await fixture();
  try {
    const receipt = await buildReceipt({
      commit: COMMIT,
      version: "1.0.0",
      runId: 7,
      ...CI_RUN,
      jobs: successfulJobs,
      directory,
    });
    // Swap the artifact after the receipt was written. Nothing inside the
    // document changed, so a validator that trusted it would still pass.
    await writeFile(
      join(directory, "npm", "tasks-linux-arm64", "bin", "opum-tasks"),
      "a different binary entirely",
    );
    const result = await validateReceipt(receipt, {
      commit: COMMIT,
      version: "1.0.0",
      directory,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toContain("linux-arm64");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the emitted document satisfies the downstream validator's rules", async () => {
  const directory = await fixture();
  try {
    const receipt = await buildReceipt({
      commit: COMMIT,
      version: "1.0.0",
      runId: 42,
      runEvent: "push",
      runRef: "refs/tags/v1.0.0",
      jobs: successfulJobs,
      directory,
    });
    // These are opum-cli-e2e/lib/native-receipts.mjs's own requirements,
    // asserted here rather than left to a downstream run: a receipt this
    // repository cannot validate is one it should not have published.
    expect(receipt.schemaVersion).toBe(1);
    expect(receipt.kind).toBe("opum.native-execution-receipt.v1");
    expect(receipt.ciRun.event).toBe("push");
    expect(receipt.ciRun.ref).toBe("refs/tags/v1.0.0");
    expect(receipt.ciRun.headSha).toBe(receipt.source.commit);
    expect(receipt.ciRun.conclusion).toBe("success");
    expect(receipt.coverageClaim.join(" ")).toContain(
      "the committed programs were executed",
    );
    expect(receipt.ciRun.url).toMatch(/\/actions\/runs\/42$/);
    expect(
      receipt.platforms.map((row: { platform: string }) => row.platform).sort(),
    ).toEqual([...REQUIRED_PLATFORMS].sort());
    for (const row of receipt.platforms) {
      expect(row.executableSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.declaredIn).toContain("taskBinarySha256");
    }
    // "These bytes were published" and "these bytes ran here" are different
    // claims; a receipt that merges them certifies more than it earned.
    expect(receipt.notClaimed.join(" ")).toContain(
      "outside its own recorded runner",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * QCLI-285. Registry read-after-write lag is real and measured worsening
 * release to release elsewhere in this fleet, so a fixed short timeout is
 * not conservative -- it is a coin flip that gets worse over time. These
 * tests never actually sleep: a fake clock and an injectable verify stand in
 * for real time and the real registry.
 */

function fakeClock(start = 0) {
  let time = start;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}

// The `verify` mocks below never read the receipt itself; only its identity
// as an opaque value being threaded through matters here.
const FAKE_RECEIPT =
  {} as import("../../../scripts/qualification/native-execution-receipt.mjs").NativeExecutionReceipt;

test("waitForPublished returns immediately once verify succeeds, without waiting out the window", async () => {
  const { now, sleep } = fakeClock();
  let calls = 0;
  const result = await waitForPublished(FAKE_RECEIPT, "1.0.0", {
    now,
    sleep,
    verify: async () => {
      calls += 1;
      return { ok: true, problems: [] };
    },
  });
  expect(result).toEqual({
    ok: true,
    problems: [],
    attempts: 1,
    timedOut: false,
  });
  expect(calls).toBe(1);
});

test("waitForPublished retries with backoff and succeeds once the registry catches up", async () => {
  const { now, sleep } = fakeClock();
  let calls = 0;
  const result = await waitForPublished(FAKE_RECEIPT, "1.0.0", {
    now,
    sleep,
    initialDelayMs: 1000,
    verify: async () => {
      calls += 1;
      return calls < 3
        ? { ok: false, problems: ["not yet visible"] }
        : { ok: true, problems: [] };
    },
  });
  expect(result).toEqual({
    ok: true,
    problems: [],
    attempts: 3,
    timedOut: false,
  });
});

test("waitForPublished reports a timeout rather than throwing when the window elapses", async () => {
  const { now, sleep } = fakeClock();
  const result = await waitForPublished(FAKE_RECEIPT, "1.0.0", {
    now,
    sleep,
    maxWaitMs: 10_000,
    initialDelayMs: 4000,
    verify: async () => ({ ok: false, problems: ["still not visible"] }),
  });
  expect(result.ok).toBe(false);
  expect(result.timedOut).toBe(true);
  expect(result.problems).toEqual(["still not visible"]);
  // The window elapsed via the fake clock, not real time.
  expect(now()).toBeGreaterThanOrEqual(10_000);
});

test("waitForPublished caps backoff at maxDelayMs rather than growing unbounded", async () => {
  const { now, sleep } = fakeClock();
  const delays: number[] = [];
  const trackedSleep = async (ms: number) => {
    delays.push(ms);
    await sleep(ms);
  };
  await waitForPublished(FAKE_RECEIPT, "1.0.0", {
    now,
    sleep: trackedSleep,
    maxWaitMs: 400_000,
    initialDelayMs: 5000,
    maxDelayMs: 20_000,
    verify: async () => ({ ok: false, problems: ["not yet"] }),
  }).catch(() => {});
  // Doubling from 5s would exceed 20s by the third retry; it must not.
  expect(Math.max(...delays)).toBeLessThanOrEqual(20_000);
});

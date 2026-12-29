import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs the shell text of the workflow step itself, with a stand-in `lore` that
 * prints the given line, so a change of the step is a change of what is tested.
 */
const STEP = "lore on PATH reports this checkout's pair version";

async function stepScript(): Promise<string> {
  const text = await Bun.file(
    join(import.meta.dir, "..", ".github", "workflows", "lore-check.yml"),
  ).text();
  const workflow = Bun.YAML.parse(text) as {
    jobs: Record<string, { steps?: { name?: string; run?: string }[] }>;
  };
  const steps = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.name === STEP);
  expect(steps).toHaveLength(1);
  return steps[0]?.run ?? "";
}

async function runStep(printed: string) {
  const folder = mkdtempSync(join(tmpdir(), "lore-version-line-"));
  try {
    writeFileSync(join(folder, "package.json"), '{"version":"1.0.0"}\n');
    writeFileSync(join(folder, "line.txt"), `${printed}\n`);
    const lore = join(folder, "lore");
    writeFileSync(lore, `#!/bin/sh\ncat "${join(folder, "line.txt")}"\n`);
    chmodSync(lore, 0o755);
    const child = Bun.spawn(["bash", "-c", await stepScript()], {
      cwd: folder,
      env: {
        ...process.env,
        PATH: `${folder}:${process.env.PATH}`,
        LORE_METHOD: "npm",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(child.stdout).text();
    return { code: await child.exited, output };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const posix = test.skipIf(process.platform === "win32");

for (const line of ["1.0.0", "1.0.0 (@opum-ai/context)"]) {
  posix(`the step accepts "${line}"`, async () => {
    const result = await runStep(line);
    expect(result.output).toContain(`reports ${line}`);
    expect(result.code).toBe(0);
  });
}

for (const line of [
  "1.0.1",
  "1.0.1 (@opum-ai/context)",
  "1.0.0-rc.1 (@opum-ai/context)",
  "1.0.0 (@opum-ai/tasks)",
  "11.0.0",
  "",
]) {
  posix(`the step refuses "${line}"`, async () => {
    const result = await runStep(line);
    expect(result.output).toContain("::error::the lore on PATH reports");
    expect(result.code).toBe(1);
  });
}

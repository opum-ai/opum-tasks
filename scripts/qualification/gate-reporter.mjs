// OTSK-670 (N1): the qualification gate runner, split out of prepublish.mjs.
//
// prepublish.mjs runs its gates at import time, so a test cannot reach its
// `record`/`command` helpers without launching a full candidate qualification.
// This module is deliberately side-effect-free: importing it runs no gate,
// spawns nothing and writes nothing, so a passing gate's report entry
// (including the bounded stdout tail, OTSK-667) and a failing gate's entry
// can be tested behaviourally against a real child process. It mirrors
// spawn-target.mjs, registry-visibility.mjs and version-parity.mjs, which
// exist for the same reason.

import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import { spawnTarget } from "./spawn-target.mjs";
import { stdoutTail } from "./stdout-tail.mjs";

const execFile = promisify(execFileCallback);

/**
 * The report accumulator and the helpers that write to it. `root` is the cwd
 * every gate runs in.
 */
export function createGateReporter({ root }) {
  const report = [];

  function record(name, status, detail) {
    report.push({ name, status, detail });
  }

  async function command(name, file, args, options = {}) {
    const { executable, argv, verbatim } = spawnTarget(file, args);
    try {
      const result = await execFile(executable, argv, {
        cwd: root,
        maxBuffer: 10 * 1024 * 1024,
        // QCLI-371: no spawned quest may reach the machine's real claude or
        // codex; set here so it is in every child's ORIGINAL environment.
        env: { ...process.env, OPUM_TASKS_AGENT_PLUGINS: "off" },
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
        ...options,
      });
      record(name, "passed", {
        command: [executable, ...argv].join(" "),
        // OTSK-667: a passing gate's stdout is what proves what ran; keep a
        // bounded tail of it in the report the CI job log prints.
        ...stdoutTail(result.stdout),
      });
      return result.stdout;
    } catch (error) {
      record(name, "failed", {
        command: [executable, ...argv].join(" "),
        exitCode: error.code ?? null,
        stderr: String(error.stderr ?? "").trim(),
        stdout: String(error.stdout ?? "").trim(),
      });
      throw error;
    }
  }

  async function attempt(gate) {
    try {
      await gate();
    } catch {
      // command() has already recorded the objective failure evidence.
    }
  }

  return { report, record, command, attempt };
}

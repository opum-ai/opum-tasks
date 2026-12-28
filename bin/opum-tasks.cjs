#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const os = require("node:os");
const { isatty } = require("node:tty");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

// OTSK-714: touch stderr now, while the terminal is still open, so a closed
// terminal does not leave this launcher behind for ever. Without this line,
// when the terminal's master closes, the lifeline pipe on fd 3 closes, and
// `Socket._destroy` in Node (node:net) reads `process.stderr`; its getter
// makes a tty stream and `uv_tty_init` opens the terminal's device again, but
// macOS blocks `open` of a terminal whose other end is gone, so the launcher
// hangs. Creating the stream here, before the spawn, avoids that later open.
// Measured: 0 of 32 hang (Tasks 16, Context 16, closed 40 to 340 ms after the
// start); the launcher ends by SIGHUP or, when done already, exit 0. stdin and
// stdout are not touched by Node here.
if (process.platform !== "win32" && isatty(2)) void process.stderr;

const platform = process.platform;
const arch = process.arch;
const packageName = `@opum-ai/tasks-${platform}-${arch}`;
const executable = platform === "win32" ? "opum-tasks.exe" : "opum-tasks";

let packageDirectory;
try {
  packageDirectory = require.resolve(`${packageName}/package.json`);
} catch {
  console.error(
    `Opum Tasks does not support ${platform}-${arch}: optional package ${packageName} is not installed. Reinstall @opum-ai/tasks with optional dependencies enabled.`,
  );
  process.exitCode = 1;
  return;
}

const binary = join(packageDirectory, "..", "bin", executable);
if (!existsSync(binary)) {
  console.error(`Opum Tasks platform package ${packageName} is missing ${executable}.`);
  process.exitCode = 1;
  return;
}

// QCLI-567 / DEC-282 (a1) item 7: the native child must not outlive this
// wrapper when the wrapper is stopped by SIGTERM, SIGINT or SIGHUP, or exits
// on an uncaught exception. spawnSync blocked the event loop, so a signal
// killed the wrapper while the native binary kept running (orphaned, PPID 1).
// Run it asynchronously, forward the terminating signals, and sweep on exit.
//
// Off a terminal the child gets its own session and process group (setsid), so
// a kill reaches anything it spawned too; the cost is that it has no
// controlling terminal. When any of stdin, stdout or stderr is a terminal it
// stays in the caller's group, so it keeps the terminal and Ctrl-C reaches it
// as before.
//
// Design ruled by DEC-282 (a2) (opum-doc ODOC-634): off a terminal the child is
// in its own session and group, a forwarded signal goes to that group, and the
// wrapper sweeps the group on exit; with a terminal on any of fds 0-2 it stays
// in the caller's group so Ctrl-C works as before. When the child dies by a
// signal the wrapper dies by that same signal (re-raised), as foreground-child
// and tini do, so a caller sees death by signal, not exit 128+n. The exception
// is SIGPIPE, SIGXFSZ and SIGUSR1, which Node does not leave at the default
// action: for those it exits 128+n (see NODE_HANDLED).
//
// OTSK-571 / DEC-282 (a2) item 2, (a20), (a21): a lifeline pipe (the native's
// fd 3) makes the native take its descendants down when this wrapper dies by any
// signal, SIGKILL included, and when a caller's group-wide SIGKILL reaches only
// the wrapper. Darwin and linux only. Residual on win32: the lifeline is not
// armed (no process groups, no killpg), so a native process can outlive a
// wrapper that is killed.
// With a terminal on any of fds 0-2 the child shares the caller's group, so a
// SIGTERM to the wrapper reaches the child only; the native reaps its own
// descendants when the lifeline closes.
//
// DEC-282 (a3): own the group only when NONE of fds 0, 1 or 2 is a terminal,
// which is every daemon and supervisor caller. With any of them on a terminal
// the child stays in the caller's group, so Ctrl-\, Ctrl-Z and /dev/tty
// prompts (an ssh passphrase during a git fetch) keep working.
const ownGroup =
  platform !== "win32" && !isatty(0) && !isatty(1) && !isatty(2);
let child;
let spawnFailed = false;

function signalChild(signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (ownGroup && typeof child.pid === "number") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // The child is already gone.
  }
}

// Registered before the spawn, so no signal can land between the two and kill
// the wrapper by default action while the child is already running.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  try {
    process.on(signal, () => signalChild(signal));
  } catch {
    // The signal is not supported on this platform.
  }
}
const NODE_HANDLED = new Set(["SIGPIPE", "SIGXFSZ", "SIGUSR1"]);

function sweepGroup() {
  if (!child) return;
  if (ownGroup && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Nothing left in the group.
    }
  } else {
    signalChild("SIGKILL");
  }
}
// Covers an uncaught exception or any other exit path that skips the handlers.
// In its own group the whole group is swept even after the child itself has
// exited: a grandchild started with SIGINT ignored survives a forwarded
// SIGINT, and must still not outlive the wrapper. A group with no members
// left answers ESRCH, which is the normal case.
process.on("exit", sweepGroup);

/**
 * The environment the program is started with. The programs send no crash reports: the two settings
 * that control this are set here, over any value the caller has, on Windows under any spelling.
 *
 * @param {Record<string, string>} extra further settings of this launcher
 */
function programEnvironment(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    const key = process.platform === "win32" ? name.toUpperCase() : name;
    if (key === "BUN_ENABLE_CRASH_REPORTING" || key === "BUN_CRASH_REPORT_URL") delete env[name];
  }
  return { ...env, BUN_ENABLE_CRASH_REPORTING: "0", ...extra };
}

function startFailed(error) {
  spawnFailed = true;
  console.error(`Opum Tasks could not start ${packageName}: ${error.message}`);
  process.exitCode = 1;
}

const lifelineArmed = platform !== "win32";
let lifeline;
try {
  child = spawn(binary, process.argv.slice(2), {
    stdio: lifelineArmed ? ["inherit", "inherit", "inherit", "pipe"] : "inherit",
    detached: ownGroup,
    env: programEnvironment(
      lifelineArmed
        ? { OPUM_TASKS_LIFELINE: `${process.pid}:${ownGroup ? "own" : "shared"}` }
        : {},
    ),
  });
  // Held for the wrapper's lifetime and never closed by it: the native reads EOF
  // on fd 3 only when this process dies, by any signal including SIGKILL.
  if (lifelineArmed && child.stdio[3]) {
    lifeline = child.stdio[3];
    lifeline.on("error", () => {});
    // 'close' waits for every stdio stream, and a grandchild that inherited fd 3
    // holds the pipe open; end our side once the child itself has exited.
    child.on("exit", () => lifeline.destroy());
  }
} catch (error) {
  // spawn() throws synchronously for some failures (ENOEXEC, E2BIG), where it
  // reports others (ENOENT, EACCES) through the 'error' event.
  // Whether a given bad file gets here is platform-specific: glibc's execvp is
  // believed to retry an ENOEXEC file through /bin/sh, so on Linux a text file
  // can run as a script instead of throwing. (Inferred, not read from a log; a
  // green preload-based test does not confirm it.)
  startFailed(error);
  return;
}
child.on("error", startFailed);
child.on("close", (status, signal) => {
  // A spawn failure also emits 'close', with a negative errno status; the
  // failure has already set exit status 1.
  if (spawnFailed) return;
  if (typeof status === "number" && status >= 0) {
    process.exitCode = status;
    return;
  }
  const number = signal && os.constants.signals[signal];
  if (!number) {
    process.exitCode = 1;
    return;
  }
  // Re-raise the child's terminating signal on ourselves. A signal kill skips
  // the 'exit' handlers, so sweep the group first; then restore the default
  // disposition and die by the signal. If the signal does not kill us (it is
  // ignored or blocked), fall back to the conventional 128+n status.
  sweepGroup();
  process.exitCode = 128 + number;
  // Node does not leave these at the default action: it ignores SIGPIPE and
  // SIGXFSZ (a self-kill would do nothing), and SIGUSR1 starts the inspector
  // on 127.0.0.1:9229. Exit 128+n for them instead of self-killing.
  if (NODE_HANDLED.has(signal)) return;
  for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.removeAllListeners(name);
  try {
    process.kill(process.pid, signal);
  } catch {
    // Not permitted on this platform; the exit status above stands.
  }
});

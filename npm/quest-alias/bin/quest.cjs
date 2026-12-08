#!/usr/bin/env node
"use strict";

// OTSK-594 / DEC-317 (a2) Q8: the `quest` alias for @opum-ai/tasks.
//
// This launcher builds no binary and implements no behaviour. It prepends the
// legacy marker as the first argument and hands over to the module's own
// wrapper, so signal forwarding, process-group handling and platform
// resolution stay in one place, and the wrapper's lifeline (OTSK-571) reaches
// the alias for free. The wrapper then runs the platform binary, which
// consumes the marker. Under the marker the legacy `browser` command is
// enabled; without it, the module refuses `browser` as an unknown command.
//
// The marker is a plain argument, never an environment variable, so no
// OPUM_TASKS_* or QUEST_* setting can switch the browser on. A person can still
// type it by hand: "only the alias sets it" means no ambient path does.
//
// MUST equal LEGACY_ALIAS_MARKER in src/application/legacy-alias.ts, which this
// file cannot import. test/otsk594-quest-alias.test.ts asserts the two match.
// Removed with the alias at the end of the alias window (OTSK-592).
const LEGACY_ALIAS_MARKER = "--opum-tasks-legacy-alias=quest";

let wrapper;
try {
  wrapper = require.resolve("@opum-ai/tasks/bin/opum-tasks.cjs");
} catch {
  console.error(
    "The quest alias could not find its module @opum-ai/tasks. Reinstall @opum-ai/quest.",
  );
  process.exitCode = 1;
  return;
}

process.argv.splice(2, 0, LEGACY_ALIAS_MARKER);
require(wrapper);

/**
 * OTSK-709 / DEC-317 (a70): the command name this program prints. The
 * alias launcher passes its marker as the first argument; everything else
 * (the npm shim, `opum tasks`, this source under bun, the binary directly)
 * prints the new name. Fixed at import so help and guide constants can use it.
 */
export const LEGACY_ALIAS_MARKER = "--opum-tasks-legacy-alias=quest";
export const COMMAND_NAME =
  process.argv[2] === LEGACY_ALIAS_MARKER ? "quest" : "opum-tasks";

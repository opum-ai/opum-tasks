// The Claude Code version the mod gate runs on, pinned in this ONE place
// (OTSK-451): the prepublication-qualification workflow installs exactly it,
// scripts/mod-test.mjs enforces it as the floor a local run needs, and the
// recorded sha256 below is the version's integrity pin. A bump here moves all
// three at once -- do not write the version string anywhere else.
//
// The recorded pin is the version PLUS the sha256 of the linux-x64 native
// binary the @anthropic-ai/claude-code wrapper's postinstall copies over
// bin/claude.exe on the ubuntu-24.04 runner (from
// @anthropic-ai/claude-code-linux-x64@<version>), measured with
// `sha256sum "$(readlink -f "$(command -v claude)")"` on that runner. The
// workflow's hash step refuses to proceed -- without ever executing the
// binary -- until the version CI installs has an entry here, so a bump is
// completed by measuring and recording its hash, not by the install line
// alone.
export const MOD_CLAUDE_VERSION = [2, 1, 358];
export const MOD_CLAUDE_VERSION_STRING = MOD_CLAUDE_VERSION.join(".");
export const MOD_CLAUDE_LINUX_X64_SHA256 = {
  // The version the gate ran on before 2.1.358, kept as the recorded history.
  "2.1.353": "6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399",
  "2.1.358": "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",
};

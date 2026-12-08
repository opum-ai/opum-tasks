// OTSK-594: what npm/ may hold. The six tasks-<platform> packages, plus the
// one alias package. Anything else is refused BY NAME rather than ignored, so a
// stray directory cannot ride a release unexamined. The platform packages are
// still validated one by one by check-package-artifacts.mjs.
export const ALIAS_DIRECTORY = "quest-alias";

export function platformPackageDirectories(entries) {
  const stray = entries.filter(
    (entry) => entry !== ALIAS_DIRECTORY && !entry.startsWith("tasks-"),
  );
  if (stray.length > 0)
    throw new Error(
      `npm/ holds an unexpected entry: ${stray.sort().join(", ")}. Only the tasks-<platform> packages and ${ALIAS_DIRECTORY} belong there.`,
    );
  return entries.filter((entry) => entry.startsWith("tasks-"));
}

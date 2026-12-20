#!/usr/bin/env node
// Records every package's prior `latest` BEFORE a promotion moves any of them
// (DEC-331 item 4, OTSK-614; the leader's ruling on the OTSK-614 plan: record,
// print the exact rollback, never roll back automatically).
//
// A CI job that moves dist-tags back on its own failure would be a second
// mutator with its own bugs, and the registry is the one place a wrong write
// is not repairable by unpublishing. So the workflow records what a repair
// would restore and prints the commands; a person decides whether to run them.
//
// The record is written in the exact shape scripts/promote-release.mjs already
// validates -- RECORD_KIND, {schemaVersion, kind, version, recordedAt,
// packages: [{name, priorLatest}]} -- so the operator machine's
// `--rollback <path>` consumes it unchanged. A CI promotion and a local one
// are repaired by the same tool, and the same refusals apply: planPromotion
// refuses a prior that is not a plain X.Y.Z release (QCLI-390) and a prior
// that leads with a release newer than this one (QCLI-405). It also refuses
// unless every package still reads release-candidate at the staged versions,
// which is the same precondition the promotion itself needs.
//
// Usage:
//   node scripts/qualification/dist-tag-record.mjs \
//     --record <path> --version <x.y.z> --launcher-rc <n>
//   node scripts/qualification/dist-tag-record.mjs \
//     --record <path> --version <x.y.z> --stored-candidate [--launcher-rc <n>]
//
// OTSK-684 N1 / DEC-317 (a17): `--stored-candidate` is the stored-candidate
// route, where the six platforms are staged at X under release-candidate and
// the launcher and alias are not staged under release-candidate at all. The
// record step then checks release-candidate only for the six platforms and
// uses launcherVersion X. Without the flag the original rc behavior is kept.
//
// Exit codes: 0 recorded, 1 refuse, 2 usage.

import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  planPromotion,
  PROMOTE_TAG,
  validateRecord,
} from "../promote-release.mjs";

const REGISTRY_FLAGS =
  "--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/";

/** The commands a person runs to put every `latest` back. Printed, never run. */
export function rollbackLines(record) {
  return [
    ...record.packages.map(
      ({ name, priorLatest }) =>
        `npm dist-tag add "${name}@${priorLatest}" ${PROMOTE_TAG} ${REGISTRY_FLAGS}`,
    ),
    `node scripts/promote-release.mjs --rollback ${record.path}`,
  ];
}

/**
 * Builds and writes the record. `plan` and `write` are injectable so the
 * refusal paths can be driven without a registry or a filesystem.
 */
export async function recordDistTags({
  recordPath,
  version,
  launcherVersion,
  storedCandidate = false,
  plan = planPromotion,
  write = writeFile,
  log = console.log,
  error = console.error,
}) {
  const planned = await plan({ version, launcherVersion, storedCandidate });
  if (!planned.ok) {
    error(`Refusing to record a promotion of ${version}:`);
    for (const problem of planned.problems) error(`  - ${problem}`);
    return 1;
  }
  const record = { ...planned.record, path: recordPath };
  // The same gate a resume and a rollback apply, run here so a record that
  // could not be rolled back is never written in the first place.
  const valid = validateRecord(record, { version });
  if (!valid.ok) {
    error(`Refusing to record a promotion of ${version}:`);
    for (const problem of valid.problems) error(`  - ${problem}`);
    return 1;
  }
  await write(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  log(
    `Recorded the prior ${PROMOTE_TAG} of all ${record.packages.length} packages in ${recordPath}, before anything moved.`,
  );
  log("To put every `latest` back by hand, if this promotion must be undone:");
  for (const line of rollbackLines(record)) log(`  ${line}`);
  return 0;
}

async function main(argv) {
  const usage =
    "usage: dist-tag-record.mjs --record <path> --version <x.y.z> (--launcher-rc <n> | --stored-candidate [--launcher-rc <n>])";
  const flag = (name) => {
    const index = argv.indexOf(name);
    const value = index === -1 ? undefined : argv[index + 1];
    return value === undefined || value.startsWith("--") ? undefined : value;
  };
  const storedCandidate = argv.includes("--stored-candidate");
  const recordPath = flag("--record");
  const version = flag("--version");
  const rc = flag("--launcher-rc");
  if (
    !recordPath ||
    !version ||
    (!storedCandidate && !rc) ||
    (rc !== undefined && !/^[1-9]\d*$/.test(rc))
  ) {
    console.error(usage);
    return 2;
  }
  return recordDistTags({
    recordPath,
    version,
    launcherVersion: storedCandidate ? version : `${version}-rc.${rc}`,
    storedCandidate,
  });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(await main(process.argv.slice(2)));
}

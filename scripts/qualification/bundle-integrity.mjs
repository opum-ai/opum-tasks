// Is what npm serves the bundle that was qualified? (QCLI-368, QCLI-366.)
//
// `--verify-published` in native-execution-receipt.mjs compares the
// EXECUTABLE inside each published tarball with the native receipt. It could
// not see QCLI-368: the win32 tarballs on npm carried the right executables
// and differed only in LICENSE and package.json line endings. The unit that
// publishes, and the unit opum-cli-e2e's receipt binds, is the whole tarball,
// so this compares the whole tarball -- npm's own dist.integrity (sha512 of
// the .tgz) against the file in the candidate bundle.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  ALIAS,
  isLauncherVersionOf,
  LAUNCHER,
  tarballName,
} from "./e2e-receipt.mjs";
import { REQUIRED_PLATFORMS } from "./native-execution-receipt.mjs";
import { REGISTRY_PINS } from "./registry-visibility.mjs";

const execFile = promisify(execFileCallback);

/**
 * `ok` only when npm's integrity for pkgName@version is this tarball's sha512.
 * A read failure is `ok: false` with `actual: null`, never a pass.
 */
export async function registryHoldsTarball(
  pkgName,
  version,
  tarball,
  { execFile: execFileFn = execFile } = {},
) {
  const expected = `sha512-${createHash("sha512")
    .update(await readFile(tarball))
    .digest("base64")}`;
  try {
    const { stdout } = await execFileFn("npm", [
      "view",
      `${pkgName}@${version}`,
      "dist.integrity",
      ...REGISTRY_PINS,
    ]);
    const actual = stdout.trim();
    return { ok: actual === expected, expected, actual };
  } catch {
    return { ok: false, expected, actual: null };
  }
}

/**
 * The package names, in the order expectedTarballNames lists them: the
 * launcher and the alias (both staged at the launcher's rc), then the platforms.
 * DEC-331: the post-approval verify run reads the launcher and platforms
 * BEFORE the alias is staged, so it passes `includeAlias: false`.
 */
export function packageNames({ includeAlias = true } = {}) {
  return [
    "@opum-ai/tasks",
    ...(includeAlias ? ["@opum-ai/quest"] : []),
    ...REQUIRED_PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}`),
  ];
}

/** The six platform packages, at X on the stored-candidate route. */
export const RECEIPT_PLATFORM_NAMES = Object.freeze(
  REQUIRED_PLATFORMS.map((platform) => `@opum-ai/tasks-${platform}`),
);

/**
 * npm's `dist.integrity` for pkgName@version, or null when the read fails or
 * returns nothing. An unreadable integrity is never an empty one.
 */
export async function registryIntegrity(
  pkgName,
  version,
  { execFile: execFileFn = execFile } = {},
) {
  try {
    const { stdout } = await execFileFn("npm", [
      "view",
      `${pkgName}@${version}`,
      "dist.integrity",
      ...REGISTRY_PINS,
    ]);
    const actual = stdout.trim();
    return actual === "" ? null : actual;
  } catch {
    return null;
  }
}

/**
 * OTSK-684 N1: the six platform packages at X as npm serves them now against
 * the candidate receipt's rows. The six platforms are live at X under
 * release-candidate; the launcher and alias are not (DEC-317 (a17)), so they
 * are deliberately not read here. An unreadable integrity is retried; a
 * mismatch or an unreadable final answer refuses.
 */
export async function verifyPlatformsAgainstReceipt({
  receipt,
  version,
  packages = RECEIPT_PLATFORM_NAMES,
  attempts = 6,
  delayMs = 15_000,
  read = registryIntegrity,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  const problems = [];
  const rows = Array.isArray(receipt?.tarballs) ? receipt.tarballs : [];
  const expected = {};
  for (const name of packages) {
    const row = rows.find(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        entry.name === name,
    );
    if (row === undefined) {
      problems.push(
        `${name}@${version}: the candidate receipt carries no row for this platform; refusing`,
      );
      continue;
    }
    if (row.version !== version) {
      problems.push(
        `${name}@${version}: the candidate receipt row is version ${JSON.stringify(row.version)}, not ${version}; refusing`,
      );
      continue;
    }
    if (
      typeof row.integrity !== "string" ||
      !/^sha512-[A-Za-z0-9+/]+=*$/.test(row.integrity)
    ) {
      problems.push(
        `${name}@${version}: the candidate receipt row integrity ${JSON.stringify(row.integrity)} is not sha512-<base64>; refusing`,
      );
      continue;
    }
    expected[name] = row.integrity;
  }
  const names = Object.keys(expected);
  const results = {};
  const totalAttempts = Math.max(1, attempts);
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    for (const name of names) {
      if (results[name]?.actual != null) continue;
      let actual;
      try {
        actual = await read(name, version);
      } catch {
        actual = null;
      }
      if (typeof actual !== "string" || actual.trim() === "") actual = null;
      else actual = actual.trim();
      results[name] = {
        expected: expected[name],
        actual,
        ok: actual === expected[name],
      };
    }
    const unread = names.filter((name) => results[name]?.actual == null);
    if (!unread.length || attempt === totalAttempts) break;
    await sleep(delayMs);
  }
  for (const name of names) {
    const result = results[name];
    if (result?.ok) continue;
    const actual = result?.actual ?? null;
    problems.push(
      actual == null
        ? `${name}@${version}: npm returned no dist.integrity`
        : `${name}@${version}: npm serves ${actual}, the candidate receipt binds ${result.expected}`,
    );
  }
  return { ok: problems.length === 0, problems, results };
}

/**
 * OTSK-684 N1, plan side: a staged tarball's computed sha512 must equal the
 * candidate receipt row for that filename AND the gate's exported launcher or
 * alias integrity for the phase. Any unbound tarball refuses.
 */
export function tarballBindingProblems({
  filename,
  sha512,
  receipt,
  phase,
  version,
  launcherIntegrity,
  aliasIntegrity,
} = {}) {
  const problems = [];
  if (typeof filename !== "string" || filename === "")
    problems.push("no tarball filename was given; refusing");
  if (typeof sha512 !== "string" || !/^sha512-[A-Za-z0-9+/]+=*$/.test(sha512))
    problems.push(
      `the tarball sha512 ${JSON.stringify(sha512)} is not sha512-<base64>; refusing`,
    );
  const rows = Array.isArray(receipt?.tarballs) ? receipt.tarballs : [];
  const row = rows.find(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      entry.filename === filename,
  );
  if (row === undefined) {
    problems.push(
      `the candidate receipt carries no row for ${filename}; refusing`,
    );
  } else {
    if (version !== undefined && row.version !== version)
      problems.push(
        `${filename}: the candidate receipt row is version ${JSON.stringify(row.version)}, not ${version}; refusing`,
      );
    if (typeof row.integrity !== "string" || row.integrity !== sha512)
      problems.push(
        `${filename} hashes to ${sha512}, not the candidate receipt row ${JSON.stringify(row.integrity)}; refusing`,
      );
  }
  if (phase !== "promote" && phase !== "alias") {
    problems.push(
      `phase ${JSON.stringify(phase)} is not promote or alias; refusing`,
    );
    return problems;
  }
  const expectedGate = phase === "promote" ? launcherIntegrity : aliasIntegrity;
  if (typeof expectedGate !== "string" || expectedGate === "")
    problems.push(
      `the gate exported no ${phase} integrity to bind ${filename}; refusing`,
    );
  else if (sha512 !== expectedGate)
    problems.push(
      `${filename} hashes to ${sha512}, not the gate's ${phase} integrity ${expectedGate}; refusing`,
    );
  return problems;
}

/**
 * Every published tarball against its bundle file. An unreadable integrity is
 * retried, because the registry's read API lags its writes; a DIFFERENT
 * integrity is not, because no amount of waiting changes published bytes.
 *
 * QCLI-399: the launcher stages as `launcherVersion` (X-rc.N), so that is the
 * version its integrity is read at; the platforms are read at `version`.
 * DEC-317 (a17)/(a44): in `storedCandidate` mode there is no rc -- the
 * candidate's launcher and alias are X, so all eight are read at X.
 */
export async function verifyRegistryHoldsBundle({
  bundleDir,
  version,
  launcherVersion,
  storedCandidate = false,
  includeAlias = true,
  attempts = 6,
  delayMs = 15_000,
  check = registryHoldsTarball,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  const names = packageNames({ includeAlias });
  // OTSK-594: expectedTarballNames now lists the alias too, so tarballs are
  // looked up by NAME rather than by position. The alias stages with the
  // launcher, so both are read at the staged rc and the platforms at X; on the
  // stored-candidate route the launcher and alias are at X too.
  const versionOf = (index) =>
    names[index] === LAUNCHER || names[index] === ALIAS
      ? storedCandidate
        ? version
        : launcherVersion
      : version;
  const files = names.map((name, index) => tarballName(name, versionOf(index)));
  const results = {};
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    for (const [index, name] of names.entries())
      if (!results[name]?.ok && results[name]?.actual == null)
        results[name] = await check(
          name,
          versionOf(index),
          join(bundleDir, "tarballs", files[index]),
        );
    const unread = names.filter((name) => results[name].actual == null);
    if (!unread.length || attempt === attempts) break;
    await sleep(delayMs);
  }
  const problems = names
    .map((name, index) => [name, `${name}@${versionOf(index)}`])
    .filter(([name]) => !results[name].ok)
    .map(([name, specifier]) =>
      results[name].actual == null
        ? `${specifier}: npm returned no dist.integrity`
        : `${specifier}: npm serves ${results[name].actual}, the qualified bundle file is ${results[name].expected}`,
    );
  return { ok: problems.length === 0, problems, results };
}

/** The staged launcher version a bundle records, checked against the release. */
export async function bundleLauncherVersion(bundleDir, version) {
  const metadata = JSON.parse(
    await readFile(
      join(bundleDir, "evidence", "package-metadata.json"),
      "utf8",
    ),
  );
  const staged = metadata?.launcher?.stagedVersion;
  if (!isLauncherVersionOf(version, staged))
    throw new Error(
      `the bundle's launcher.stagedVersion is ${JSON.stringify(staged)}, not ${version}-rc.<N>`,
    );
  // OTSK-594: the alias stages with the launcher, at the same rc.
  if (metadata?.alias?.stagedVersion !== staged)
    throw new Error(
      `the bundle's alias.stagedVersion is ${JSON.stringify(metadata?.alias?.stagedVersion)}, the launcher's is ${staged}; they stage together`,
    );
  return staged;
}

async function main(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    const value = index === -1 ? undefined : argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${name} <value> is required`);
    return value;
  };
  const version = flag("--version");
  const receiptPath =
    argv.indexOf("--receipt") === -1 ? undefined : flag("--receipt");
  if (receiptPath !== undefined) {
    let receipt;
    try {
      receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    } catch (error) {
      console.error(
        `the candidate receipt ${JSON.stringify(receiptPath)} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    }
    const verdict = await verifyPlatformsAgainstReceipt({ receipt, version });
    if (!verdict.ok) {
      console.error(
        `npm does not serve the six platforms at ${version} as the candidate receipt binds them (OTSK-684 N1):`,
      );
      for (const problem of verdict.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log(
      `npm serves all ${RECEIPT_PLATFORM_NAMES.length} platform packages at ${version} as the candidate receipt binds them.`,
    );
    return;
  }
  const bundleDir = flag("--bundle");
  const storedCandidate = argv.includes("--stored-candidate");
  const includeAlias = !argv.includes("--without-alias");
  const launcherVersion = storedCandidate
    ? version
    : await bundleLauncherVersion(bundleDir, version);
  const verdict = await verifyRegistryHoldsBundle({
    bundleDir,
    version,
    launcherVersion,
    storedCandidate,
    includeAlias,
  });
  if (!verdict.ok) {
    console.error(
      `npm does not serve the qualified bundle for ${version} (QCLI-368):`,
    );
    for (const problem of verdict.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(
    storedCandidate
      ? `npm serves all ${packageNames({ includeAlias }).length} stored-candidate tarballs at ${version} byte-identical to the qualified bundle.`
      : `npm serves all ${packageNames({ includeAlias }).length} staged tarballs (platforms ${version}, launcher ${launcherVersion}) byte-identical to the qualified bundle.`,
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

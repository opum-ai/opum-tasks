import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  checkVersionParity,
  PEER,
  peerReadArgs,
  readPeerVersion,
  requireVersionParity,
} from "../scripts/qualification/version-parity.mjs";

/**
 * QCLI-386, constitution Article 3 clause 6: each CLI's release workflow
 * refuses to publish when the lore and quest version numbers differ.
 */

const repo = join(import.meta.dir, "..");
const answering = (stdout: string) => async () => ({ stdout });

test("the peer is opum-context's package.json on dev (OTSK-659)", () => {
  expect(PEER).toEqual({
    repository: "opum-ai/opum-context",
    ref: "dev",
    packageName: "@opum-ai/context",
  });
});

test("matching versions pass and say what was compared", async () => {
  const verdict = await requireVersionParity({
    version: "0.11.0",
    read: async () => ({
      version: "0.11.0",
      source: "opum-ai/opum-context@dev:package.json",
    }),
  });
  expect(verdict.ok).toBe(true);
  if (verdict.ok) expect(verdict.message).toContain("opum-context 0.11.0");
});

test("a mismatch refuses and names both versions and the ref read", () => {
  const verdict = checkVersionParity({
    version: "0.11.0",
    peerRead: {
      version: "0.9.3",
      source: "opum-ai/opum-context@dev:package.json",
    },
  });
  expect(verdict.ok).toBe(false);
  if (verdict.ok) return;
  expect(verdict.problem).toContain("opum-tasks is 0.11.0");
  expect(verdict.problem).toContain("opum-context is 0.9.3");
  expect(verdict.problem).toContain("opum-ai/opum-context@dev");
});

test("a read failure refuses rather than passes", async () => {
  const read = await readPeerVersion({
    execFile: async () => {
      throw Object.assign(new Error("fail"), {
        stderr: "gh: Not Found (HTTP 404)",
      });
    },
  });
  expect(read.version).toBeNull();
  const verdict = checkVersionParity({ version: "0.11.0", peerRead: read });
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.problem).toContain("HTTP 404");
});

test("malformed JSON, another package, and a missing version all refuse, with the reason pinned", async () => {
  const malformed = await readPeerVersion({
    execFile: answering("<html>"),
  });
  expect(malformed.version).toBeNull();
  expect(
    checkVersionParity({ version: "0.11.0", peerRead: malformed }).ok,
  ).toBe(false);

  // The realistic wrong-package failure: the ALIAS at the matching version.
  // It must refuse on the name, and the reason must say so.
  const alias = await readPeerVersion({
    execFile: answering(
      JSON.stringify({ name: "@opum-ai/lore", version: "1.0.0" }),
    ),
  });
  expect(alias).toMatchObject({
    version: null,
    error: expect.stringContaining("names package"),
  });
  expect(checkVersionParity({ version: "1.0.0", peerRead: alias }).ok).toBe(
    false,
  );

  // The right package with no version: refused on the VERSION branch, not
  // mistaken for a wrong package.
  const versionless = await readPeerVersion({
    execFile: answering(JSON.stringify({ name: "@opum-ai/context" })),
  });
  expect(versionless).toMatchObject({
    version: null,
    error: "carries no version",
  });
  expect(
    checkVersionParity({ version: "0.11.0", peerRead: versionless }).ok,
  ).toBe(false);
});

test("a well-formed Context manifest is read", async () => {
  const read = await readPeerVersion({
    execFile: answering(
      JSON.stringify({ name: "@opum-ai/context", version: "0.11.0" }),
    ),
  });
  expect(read).toEqual({
    version: "0.11.0",
    source: "opum-ai/opum-context@dev:package.json",
  });
});

// QCLI-396: the read pins the host, so a GH_HOST in the environment cannot
// redirect the peer read away from github.com (mirror of Context's read).

/** A stub execFile that records the { file, args } the real call would pass. */
function capturing() {
  const calls: Array<{ file: string; args: string[] }> = [];
  const execFile = async (file: string, args: readonly string[]) => {
    calls.push({ file, args: [...args] });
    return {
      stdout: JSON.stringify({ name: "@opum-ai/context", version: "0.11.0" }),
    };
  };
  return { calls, execFile };
}

test("the peer read passes --hostname github.com, exactly peerReadArgs()", async () => {
  const { calls, execFile } = capturing();
  await readPeerVersion({ execFile });
  const expected = [
    "api",
    "--hostname",
    "github.com",
    "-H",
    "Accept: application/vnd.github.raw",
    "repos/opum-ai/opum-context/contents/package.json?ref=dev",
  ];
  expect(calls).toHaveLength(1);
  expect(calls[0].file).toBe("gh");
  expect(calls[0].args).toEqual(expected);
  expect(peerReadArgs()).toEqual(calls[0].args);
});

test("a non-github GH_HOST cannot redirect the peer read", async () => {
  const prior = process.env.GH_HOST;
  process.env.GH_HOST = "evil.example";
  try {
    const { calls, execFile } = capturing();
    await readPeerVersion({ execFile });
    expect(calls[0].args.slice(0, 3)).toEqual([
      "api",
      "--hostname",
      "github.com",
    ]);
    expect(calls[0].args).toContain("github.com");
    expect(calls[0].args).not.toContain("evil.example");
  } finally {
    if (prior === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = prior;
  }
});

test("the local publisher checks parity before any receipt, credential or publish", async () => {
  const source = await readFile(
    join(repo, "scripts", "publish-release.mjs"),
    "utf8",
  );
  const parity = source.indexOf("await requireVersionParity(");
  expect(parity).toBeGreaterThan(-1);
  for (const later of [
    "validateReceipt(receipt",
    "await resolveToken()",
    "await publishPlatformsThenWrapper({",
  ])
    expect(parity).toBeLessThan(source.indexOf(later));
  // Not behind the dry-run switch: a dry run answers "would this publish".
  expect(source.slice(0, parity)).not.toMatch(/if \(!dryRun\)\s*$/);
});

test("release.yml runs the parity gate before its first npm stage publish", async () => {
  const workflow = await readFile(
    join(repo, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const gate = workflow.indexOf(
    "scripts/qualification/version-parity.mjs --require",
  );
  expect(gate).toBeGreaterThan(-1);
  // OTSK-630: the credential job stages through its guarded `npmc`; both
  // spellings count, and the publish line must actually be present.
  const publish = workflow.search(/^\s+npmc? stage publish "/m);
  expect(publish).toBeGreaterThan(-1);
  expect(gate).toBeLessThan(publish);
});

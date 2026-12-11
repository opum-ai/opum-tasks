import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  checkVersionParity,
  PEER,
  readPeerVersion,
} from "../scripts/qualification/version-parity.mjs";

/**
 * OTSK-659. The version-parity gate read `opum-ai/lore-cli@main`, frozen since
 * the 2026-12 rebrand, so on the stage path (release.yml runs it with
 * `--require` ahead of the pair gate) it compared Tasks 1.0.0 against a
 * repository nobody updates. The peer is `opum-ai/opum-context@dev`, whose
 * root package is `@opum-ai/context`.
 *
 * These cases are drawn from the REAL Context package.json: the fixture is the
 * manifest captured verbatim from
 * `opum-ai/opum-context@5da7d35bb0c90000a79dc2c6c6df1fdbb1ebfee1`
 * (opum-ai/opum-context#77 head, the commit that carries 1.0.0) on 2026-12-11,
 * sha256-pinned so an edit must re-capture rather than drift. The reader runs
 * offline; the live positive control (the same read against the real ref,
 * naming Context and the version) is recorded in the PR evidence.
 */

const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "otsk659",
  "context-package.json",
);

// sha256 of the fixture exactly as captured (see the docblock).
const CAPTURED_SHA256 =
  "f64bd388e3d0c577c93a9ad063d67163dc98cc0b3b5551619b0f5c78b0b1aef5";

const answering = (stdout: string) => async () => ({ stdout });

test("the peer is opum-ai/opum-context's package.json on dev, named @opum-ai/context", () => {
  expect(PEER).toEqual({
    repository: "opum-ai/opum-context",
    ref: "dev",
    packageName: "@opum-ai/context",
  });
});

test("the fixture is the real Context manifest, captured at opum-ai/opum-context@5da7d35b", async () => {
  const text = await readFile(FIXTURE, "utf8");
  // Positive control: these are the captured bytes, not a lookalike.
  expect(createHash("sha256").update(text).digest("hex")).toBe(CAPTURED_SHA256);
  expect(JSON.parse(text)).toMatchObject({
    name: "@opum-ai/context",
    version: "1.0.0",
  });
});

test("the real Context 1.0.0 manifest passes against a 1.0.0 checkout, and the read names the peer (green)", async () => {
  const text = await readFile(FIXTURE, "utf8");
  const read = await readPeerVersion({ execFile: answering(text) });
  expect(read).toEqual({
    version: "1.0.0",
    source: "opum-ai/opum-context@dev:package.json",
  });
  const verdict = checkVersionParity({ version: "1.0.0", peerRead: read });
  expect(verdict.ok).toBe(true);
  if (verdict.ok) {
    expect(verdict.message).toContain("opum-tasks 1.0.0");
    expect(verdict.message).toContain("opum-context 1.0.0");
    expect(verdict.message).toContain("opum-ai/opum-context@dev");
  }
});

test("the same real manifest at a different version refuses and names both sides (red)", async () => {
  const text = await readFile(FIXTURE, "utf8");
  const read = await readPeerVersion({ execFile: answering(text) });
  const verdict = checkVersionParity({ version: "1.0.1", peerRead: read });
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.problem).toContain("opum-tasks is 1.0.1");
    expect(verdict.problem).toContain("opum-context is 1.0.0");
    expect(verdict.problem).toContain("opum-ai/opum-context@dev");
  }
});

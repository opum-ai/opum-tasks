#!/usr/bin/env node
// QCLI-267. A published version's provenance must be something this
// repository can still show you.
//
// What went wrong without this: @opum-ai/quest 0.6.0 records
// gitHead=ce551cf4, the repository was deleted and recreated on 2026-09-10,
// and ce551cf4 no longer exists -- `GET /commits/ce551cf4` returns HTTP 422.
// The v0.6.0 tag meanwhile peels to the post-recreation initial commit. So
// the public record asserted a provenance the repository contradicted, and
// nothing anywhere noticed. A downstream site found it by getting a 404 on a
// link it served in production.
//
//   --pre   before publishing: the tag, the commit and package.json agree,
//           and the commit is reachable from the default branch. Cheap, and
//           catches a release cut from a ref that is not in the history.
//
// The post-publish commit binding was retired by OTSK-623 AC1. `--post`
// compared a registry gitHead -- which a tarball publish never records -- and,
// when none was recorded, ran the QCLI-555 bundle/receipt route. BOTH halves
// were retired with it, and each now lives elsewhere: the published-bytes
// compare in bundle-integrity.mjs --without-alias, the e2e receipt in
// release.yml's gate job, and the source binding in G3 in release-verify.yml
// (the signed SLSA statement's repository and commit == the PROVEN SHA, and
// its subject sha512 == the served dist.integrity; the signature is not
// verified, OTSK-627). ODOC-664, opum-ai/opum-doc#2321, DEC-331 (a5).
// `--post` now refuses with a usage error; the tag peel stays covered by the
// AC3 refusals.
//
// This mode cannot repair an old release. The point is that a NEW one cannot
// silently acquire a claim the repository contradicts.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const mode = process.argv[2];
if (mode === "--post") {
  console.error(
    "usage: release-provenance.mjs --pre (--post was retired by OTSK-623 AC1; G3 in release-verify.yml binds the commit to the proven SHA, ODOC-664)",
  );
  process.exit(2);
}
if (mode !== "--pre") {
  console.error("usage: release-provenance.mjs --pre");
  process.exit(2);
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const sha = process.env.GITHUB_SHA ?? git("rev-parse", "HEAD");
const ref = process.env.GITHUB_REF ?? "";

// 1. The tag names the version package.json declares. A release cut from a
//    tag that disagrees with the manifest publishes one version under
//    another's name.
const tag = ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : "";
if (!tag) fail(`Not dispatched against a tag (GITHUB_REF=${ref || "unset"}).`);
if (tag !== `v${version}`)
  fail(`Tag ${tag} does not match package.json version ${version}.`);

// 2. The commit exists here. Trivially true in a checkout, which is the
//    point: it is the reachability below that this pairs with.
try {
  execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
    stdio: "ignore",
  });
} catch {
  fail(`Released commit ${sha} is not a commit in this repository.`);
}

// 3. It is reachable from the default branch. A tag pointing at an orphan
//    or a discarded branch is exactly the shape that survives a history
//    rewrite while meaning nothing.
let reachable = false;
try {
  git("fetch", "--quiet", "origin", "main");
  execFileSync("git", ["merge-base", "--is-ancestor", sha, "origin/main"], {
    stdio: "ignore",
  });
  reachable = true;
} catch {
  reachable = false;
}
if (!reachable)
  fail(
    `Released commit ${sha} is not an ancestor of origin/main. A tag outside the mainline history is the shape that outlives the history it pointed into.`,
  );

console.log(
  `Provenance pre-check passed: ${tag} -> ${sha}, reachable from origin/main.`,
);
process.exit(0);

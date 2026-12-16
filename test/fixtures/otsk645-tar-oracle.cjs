// OTSK-667. The node-tar differential oracle. Run by the probed REAL Node
// (not Bun): loads the pinned npm tree's bundled node-tar, reads one archive,
// and prints what it saw as JSON. Whatever runtime actually ran is printed
// with the verdict, so the caller can assert it on every call.
//
// argv (after node and this script): <archive> <npm-root> <strict:strict|lenient>
const path = require("node:path");
const tar = require(path.join(process.argv[3], "node_modules", "tar"));
const tarVersion = require(
  path.join(process.argv[3], "node_modules", "tar", "package.json"),
).version;
const strict = process.argv[4] === "strict";
const runtime = {
  nodeVersion: process.version,
  execPath: process.execPath,
  tarVersion,
  bun: process.versions.bun,
};
const warnings = [];
const entries = [];
tar
  .t({
    file: process.argv[2],
    strict,
    onentry: (entry) =>
      entries.push({ path: entry.path, size: entry.size }),
    onwarn: (code, message) => warnings.push({ code, message }),
  })
  .then(() =>
    console.log(JSON.stringify({ ok: true, warnings, entries, ...runtime })),
  )
  .catch((error) =>
    console.log(
      JSON.stringify({
        ok: false,
        warnings,
        entries,
        ...runtime,
        error: String((error && error.message) || error),
      }),
    ),
  );

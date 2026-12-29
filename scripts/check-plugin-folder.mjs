// OTSK-754: prove that the plugin's folder at one commit holds the same files,
// byte for byte and mode for mode, as the plugin of a released tag had at the
// repository root. Run it once per marketplace commit pin:
//
//   node scripts/check-plugin-folder.mjs <commit> [tag, default v1.0.2]
//
// It reads git objects only, never the working tree. Exit 0 identical, 1 a
// difference, 2 git could not be read.
import { execFileSync } from "node:child_process";

const OLD_PLACES = [".claude-plugin", "hooks", "types", "skills"];
// The files the plugin had at the root. A read of fewer proves nothing.
const EXPECTED = 7;
const FOLDER = "plugin/";

const [commit, tag = "v1.0.2"] = process.argv.slice(2);
if (!commit) {
  console.error("usage: check-plugin-folder.mjs <commit> [tag]");
  process.exit(2);
}

/** path -> "<mode> <object id>" for every file under `paths` at `rev`. */
function filesAt(rev, paths) {
  const listed = execFileSync(
    "git",
    ["ls-tree", "-r", "-z", "--full-tree", rev, "--", ...paths],
    { encoding: "utf8" },
  );

  return new Map(
    listed
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split("\t");
        const [mode, , id] = meta.split(" ");

        return [path, `${mode} ${id}`];
      }),
  );
}

let released;
let folder;
let leftovers;
try {
  released = filesAt(tag, [...OLD_PLACES, "LICENSE"]);
  folder = filesAt(commit, [FOLDER]);
  leftovers = filesAt(commit, OLD_PLACES);
} catch (error) {
  console.error(`git could not be read: ${error.message}`);
  process.exit(2);
}

const license = released.get("LICENSE");
released.delete("LICENSE");
const problems = [];
if (released.size !== EXPECTED) {
  problems.push(
    `read ${released.size} plugin files at ${tag}, expected ${EXPECTED}`,
  );
}
if (!license) problems.push(`no LICENSE at ${tag}`);

const wanted = new Map(
  [...released].map(([path, entry]) => [`${FOLDER}${path}`, entry]),
);
wanted.set(`${FOLDER}LICENSE`, license);
for (const [path, entry] of wanted) {
  if (!folder.has(path)) problems.push(`missing: ${path}`);
  else if (folder.get(path) !== entry) {
    problems.push(`differs: ${path} (${folder.get(path)}, not ${entry})`);
  }
}
for (const path of folder.keys()) {
  if (!wanted.has(path)) problems.push(`extra: ${path}`);
}
for (const path of leftovers.keys()) {
  problems.push(`still at the old place: ${path}`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(
  `${released.size} plugin files identical to ${tag}, 1 LICENSE copy, nothing else`,
);

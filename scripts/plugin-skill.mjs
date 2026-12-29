// Regenerate or check the committed opum-tasks plugin skill (QCLI-372).
// `bun run scripts/plugin-skill.mjs` exits 1 when the committed copy differs
// from what the CLI generates; `--write` rewrites it.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  pluginSkillRelPath,
  questSkillDoc,
} from "../src/application/agents/agent-instructions.ts";

const expected = questSkillDoc("plugin");
// The path inside the plugin is the CLI's; the plugin itself lives in plugin/.
const skillPath = join("plugin", pluginSkillRelPath);
if (process.argv.includes("--write")) {
  await writeFile(skillPath, expected);
  console.log(`wrote ${skillPath}`);
} else {
  const committed = await readFile(skillPath, "utf8");
  if (committed !== expected) {
    console.error(
      `${skillPath} differs from the generated plugin skill; run: bun run scripts/plugin-skill.mjs --write`,
    );
    process.exit(1);
  }
  console.log(`${skillPath} is current`);
}

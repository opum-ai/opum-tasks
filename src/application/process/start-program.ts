/**
 * The CLI may import only application modules (scripts/check-layers.mjs), so
 * this re-exports the shared start planner from ports for src/cli/.
 */
export {
  FOLDER_GONE,
  findProgram,
  planStart,
  startFolderGone,
  startRefusal,
  type StartEnvironment,
  type StartPlan,
} from "../../ports/process/start-program.ts";

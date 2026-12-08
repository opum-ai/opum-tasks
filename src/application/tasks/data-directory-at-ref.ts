import {
  activeDataDirectory,
  classifyDataDirectory,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
} from "../../domain/data-directory.ts";
import type { GitPort } from "../../ports/git.ts";

/** Whether `<revision>:<path>` names a tree Git can resolve. */
async function revisionHasTree(
  git: GitPort,
  repositoryPath: string,
  revision: string,
  path: string,
): Promise<boolean> {
  try {
    await git.treeHash(repositoryPath, revision, path);
    return true;
  } catch {
    // An absent tree and a damaged object both reject here. A read at a ref
    // treats both as "this directory carries nothing", which is the same
    // degradation every other ref read already keeps.
    return false;
  }
}

/**
 * OTSK-601: which data directory a REVISION carries.
 *
 * A ref is independent of the working tree: a sibling branch mid-migration may
 * have only `.opum/tasks/`, an older one only `.quest/`, and a branch cut
 * between the two may carry both. The classification is the same one
 * {@link activeDataDirectory} applies to the working tree, decided from the
 * revision's own trees: the new directory wins when present (the `both` read
 * policy of DEC-317 (a9)), otherwise the legacy one, and a revision with
 * neither answers the legacy directory because listing an absent tree yields
 * no records either way.
 */
export async function dataDirectoryAtRevision(
  git: GitPort,
  repositoryPath: string,
  revision: string,
): Promise<string> {
  if (await revisionHasTree(git, repositoryPath, revision, NEW_DATA_DIRECTORY))
    return activeDataDirectory(
      classifyDataDirectory({ hasNew: true, hasLegacy: false }),
    );
  const hasLegacy = await revisionHasTree(
    git,
    repositoryPath,
    revision,
    LEGACY_DATA_DIRECTORY,
  );
  return activeDataDirectory(
    classifyDataDirectory({ hasNew: false, hasLegacy }),
  );
}

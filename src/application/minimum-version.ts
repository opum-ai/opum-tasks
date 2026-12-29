import {
  MinimumVersionError,
  type MinimumProblem,
  unmetMinimum,
} from "../domain/minimum-version.ts";
import type { WorkspacePort } from "../ports/workspaces.ts";
import { QUEST_VERSION } from "./version.ts";

export {
  MinimumVersionError,
  type MinimumProblem,
} from "../domain/minimum-version.ts";

const UPDATE_HINT =
  "update with `npm install -g @opum-ai/tasks@latest`; reading still works";

/** What stops this version from writing to the workspace at `path`. */
export async function minimumVersionProblem(
  port: WorkspacePort,
  path: string,
): Promise<MinimumProblem | undefined> {
  return unmetMinimum(await port.formatMinimum?.(path), QUEST_VERSION);
}

export async function assertMinimumVersion(
  port: WorkspacePort,
  path: string,
): Promise<void> {
  const problem = await minimumVersionProblem(port, path);
  if (problem) throw new MinimumVersionError(problem);
}

const TOML_REASON = {
  toml: "can't be read as TOML",
  number:
    "can't be read as TOML: a whole number beyond 2^53 must be written in quotes",
} as const;

export function minimumVersionMessage({
  file,
  minimum,
  cause,
}: MinimumProblem) {
  if (minimum !== null)
    return `this project needs Opum Tasks ${minimum} or newer to write, and this is ${QUEST_VERSION} ([format] minimum in ${file})`;
  const unread = `the minimum version for writing can't be read ([format] minimum in ${file}).`;
  return cause
    ? `${unread} The file ${TOML_REASON[cause]}. Correct the file, or remove the setting.`
    : `${unread} Give a full version such as "1.2.3", or remove the setting.`;
}

export function minimumVersionHint({ minimum }: MinimumProblem) {
  return minimum === null
    ? "correct or remove the setting, then retry; reading still works"
    : UPDATE_HINT;
}

export function minimumVersionInput({ file, minimum }: MinimumProblem) {
  return {
    reason: "minimum_version",
    file,
    minimum,
    version: QUEST_VERSION,
  };
}

type Unread = Awaited<
  ReturnType<NonNullable<WorkspacePort["unreadConfiguration"]>>
>;

/** The warning of a write while `workspace.toml` can't be read. */
export function unreadWarning({ file, cause }: NonNullable<Unread>) {
  return cause === "unopened"
    ? `warning: ${file} could not be opened, so its settings, and a minimum version if there is one, were not read.`
    : `warning: ${file} ${TOML_REASON[cause]}. A minimum version for writing, if there is one, was not read.`;
}

const UNREAD_HINT = {
  unopened:
    "make it a file that can be read; until then its settings, and a minimum version if there is one, are not read",
  toml: "correct the file so that it can be read as TOML; until then a minimum version, if there is one, is not read",
  number:
    "write each whole number beyond 2^53 in quotes; until then a minimum version, if there is one, is not read",
} as const;

/** `doctor`'s issue for a `workspace.toml` that can't be read. */
export function unreadDoctorIssues(unread: Unread) {
  if (!unread) return [];
  return [
    {
      code: "workspace_unreadable" as const,
      file: unread.file,
      hint: UNREAD_HINT[unread.cause],
    },
  ];
}

/** `doctor`'s issue for a minimum this version doesn't meet or can't read. */
export function minimumVersionDoctorIssues(
  problem: MinimumProblem | undefined,
) {
  if (!problem) return [];
  return [
    {
      code:
        problem.minimum === null
          ? ("minimum_version_invalid" as const)
          : ("minimum_version_not_met" as const),
      file: problem.file,
      minimum: problem.minimum,
      version: QUEST_VERSION,
      hint: minimumVersionHint(problem),
    },
  ];
}

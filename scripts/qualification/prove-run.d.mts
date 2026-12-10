// Types for the OTSK-620 run proof: a qualification run is evidence only if
// its event, head repository, head sha and workflow path say it built the
// commit being released.

/** A run as GET /repos/{owner}/{repo}/actions/runs/{id} returns it. */
export interface ProbedRun {
  id?: number | string;
  databaseId?: number | string;
  created_at?: string;
  event?: string;
  path?: string;
  head_sha?: string;
  head_branch?: string;
  head_repository?: { full_name?: string };
}

export interface RunExpectations {
  path: string;
  events: string[];
  headRepository: string;
  headSha: string;
  headBranch?: string;
}

/** Reasons the run does not prove the commit; empty means it does. */
export function runProofProblems(
  run: unknown,
  expectations?: Partial<RunExpectations>,
): string[];

export interface RejectedRun {
  id: string;
  problems: string[];
}

export interface RunSelection {
  chosen: ProbedRun | null;
  qualifying: ProbedRun[];
  rejected: RejectedRun[];
  problems: string[];
}

/** Prove every run and choose the newest qualifying one. */
export function selectQualificationRun(
  runs: unknown,
  expectations?: Partial<RunExpectations>,
): RunSelection;

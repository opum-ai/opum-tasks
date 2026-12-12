// Types for the candidate-declaration cross-check (OTSK-665).

export const STAGE_JOB_NAME: string;
export const CANDIDATE_STAGE_STEP_NAME: string;

export function declarationProblems(
  jobs: unknown,
  options?: { candidateRunId?: string },
): { problems: string[]; declared: boolean };

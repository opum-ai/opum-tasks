import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises";

/** A file as it was before a command touched it. */
export interface FileBackup {
  readonly path: string;
  /** Absent when there was no file. */
  readonly bytes?: Buffer;
  readonly mode?: number;
}

export interface RestoreFailure {
  readonly path: string;
  readonly reason: string;
}

/** An undo that could not put every file back. It must never read as "nothing
 * was changed", so it names the files and carries the first failure. */
export class RestoreFailedError extends Error {
  constructor(
    readonly files: readonly string[],
    cause: unknown,
  ) {
    super(
      `The change failed (${cause instanceof Error ? cause.message : String(cause)}), and these files could not be put back as they were: ${files.join(", ")}. All other task files are as before.`,
      { cause },
    );
    this.name = "RestoreFailedError";
  }
}

async function readIfPresent(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function backUpFile(path: string): Promise<FileBackup> {
  const bytes = await readIfPresent(path);
  if (bytes === undefined) return { path };
  return { path, bytes, mode: (await stat(path)).mode & 0o7777 };
}

/** Writes through a temporary file and a rename, keeping `mode` if given. */
export async function replaceFile(
  path: string,
  content: string | Buffer,
  mode?: number,
): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content);
    if (mode !== undefined) await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Puts every file back byte for byte, and removes one that was not there.
 * Every file is tried, also after another one failed. */
export async function restoreFiles(
  backups: readonly FileBackup[],
): Promise<readonly RestoreFailure[]> {
  const failures: RestoreFailure[] = [];
  for (const backup of backups) {
    try {
      const present = await readIfPresent(backup.path);
      if (backup.bytes === undefined) {
        if (present !== undefined) await rm(backup.path, { force: true });
      } else if (!present?.equals(backup.bytes))
        await replaceFile(backup.path, backup.bytes, backup.mode);
    } catch (error) {
      failures.push({
        path: backup.path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return failures;
}

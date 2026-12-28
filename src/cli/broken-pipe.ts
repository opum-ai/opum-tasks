/**
 * OTSK-747: a reader that stops early (`... | head -1`) closes the pipe while
 * output is still being written. That gets no text: the exit code is 1, because
 * the output is incomplete. Every other write error is raised as before.
 */
export function quietBrokenPipe(stream: NodeJS.EventEmitter): void {
  const onError = (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      process.exitCode = 1;
      return;
    }
    // Hand it back: with no listener left it is uncaught, as without this one.
    stream.removeListener("error", onError);
    stream.emit("error", error);
  };
  stream.on("error", onError);
}

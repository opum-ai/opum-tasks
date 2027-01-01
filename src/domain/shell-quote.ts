/** Double quotes, which sh, cmd.exe and PowerShell all read. PowerShell also
 * reads a bare `,` or a leading `@` as its own syntax. */
export function shellQuote(value: string): string {
  if (/^(?!@)[A-Za-z0-9_./:@%+-]+$/u.test(value)) return value;
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`");
  return `"${escaped}"`;
}

/** The path as one word of a command to paste. The answer is printed as JSON,
 * where `"` and `\` get a backslash in front, so only single quotes keep their
 * meaning. PowerShell reads U+2018 to U+201B as single quotes too, and `/` as
 * `\`. Undefined when no quoting survives both; then no command is printed. */
function pastedPath(
  value: string,
  platform: NodeJS.Platform,
): string | undefined {
  const windows = platform === "win32";
  const path = windows ? value.replaceAll("\\", "/") : value;
  if (/["\\\p{Cc}]/u.test(path) || (!windows && path.includes("'")))
    return undefined;
  return `'${windows ? path.replace(/['\u2018-\u201b]/gu, "$&$&") : path}'`;
}

/** `step`, with the command to paste behind it when there is one. */
function withCommand(
  step: string,
  from: string,
  to: string,
  platform: NodeJS.Platform,
  command: (from: string, to: string) => string,
): string {
  const source = pastedPath(from, platform);
  const target = pastedPath(to, platform);
  if (source === undefined || target === undefined) return `${step}.`;
  return platform === "win32"
    ? `${step}. In PowerShell: ${command(source, target)}`
    : `${step}: ${command(source, target)}`;
}

/** The last words of the refusal that names a misnamed file, with a command
 * that renames it and never replaces a file. PowerShell's `Move-Item` without
 * `-Force` refuses an existing destination, and `-LiteralPath` keeps brackets
 * from being read as a wildcard. */
export function moveInstruction(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return withCommand(
    "then run the command again",
    from,
    to,
    platform,
    platform === "win32"
      ? (a, b) => `Move-Item -LiteralPath ${a} -Destination ${b}`
      : (a, b) => `mv -n ${a} ${b}`,
  );
}

/** The last words of migrate's refusal of a linked instruction file, with a
 * command that puts a copy of the link's target in the place of the link. */
export function unlinkInstruction(
  target: string,
  link: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return withCommand(
    "then run migrate again",
    target,
    link,
    platform,
    platform === "win32"
      ? (a, b) =>
          `Remove-Item -LiteralPath ${b}; Copy-Item -LiteralPath ${a} -Destination ${b}`
      : (a, b) => `rm ${b} && cp ${a} ${b}`,
  );
}

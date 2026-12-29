/**
 * What is said when a program that asks a remote fails. The program's own text
 * is only used to recognise a known kind of failure and is never repeated, so
 * nothing from an address can be shown or stored.
 */
const KINDS: readonly (readonly [RegExp, string])[] = [
  [/could not resolve host|name or service not known/iu, "host not found"],
  [
    /authentication failed|permission denied|could not read (username|password)|bad credentials|gh auth login|HTTP 40[13]|error: 40[13]/iu,
    "sign-in refused",
  ],
  [
    /repository\b.*\bnot found|does not appear to be a git repository|could not resolve to a repository/iu,
    "repository not found",
  ],
  [/timed? ?out/iu, "time-out"],
  [
    /failed to connect|connection (refused|reset|closed)|could not connect|error connecting|network is unreachable|no route to host/iu,
    "no connection",
  ],
];

/** ", <kind>" for a text of a known kind, else nothing. */
function kindOf(text: string): string {
  const kind = KINDS.find(([pattern]) => pattern.test(text))?.[1];
  return kind === undefined ? "" : `, ${kind}`;
}

/** `<what> (exit 1, <kind>). Run `<command>` to see <whose> own message.` */
export function remoteFailure(
  what: string,
  ending: { readonly exitCode: number; readonly signal: string | null },
  text: string,
  see: { readonly command: string; readonly whose: string },
): string {
  const how =
    ending.signal === null
      ? `exit ${ending.exitCode}`
      : `signal ${ending.signal}`;
  return `${what} (${how}${kindOf(text)}). Run \`${see.command}\` to see ${see.whose} own message.`;
}
